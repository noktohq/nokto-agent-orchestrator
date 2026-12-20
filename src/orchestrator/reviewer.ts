import type { z } from 'zod';
import { runCommand } from '../providers/exec.js';
import {
  parseStructured,
  ProviderUnavailableError,
  StructuredOutputError,
} from '../providers/provider.js';
import { availableProviders, pickProvider } from '../providers/registry.js';
import { GIT_SAFETY_ARGS, inspectionGitEnv } from '../security/gitIntegrity.js';
import { callStructured, type CallContext } from './modelCall.js';
import { normalizeSeverity, REVIEW_JSON_SCHEMA, reviewSchema } from './schemas.js';
import type { OrchestratorConfig } from '../config.js';
import type {
  ProviderName,
  ReviewFinding,
  ReviewResult,
  TaskContract,
  TaskPlan,
} from '../types.js';

export const REVIEW_JSON_SCHEMA_HINT = `Svar KUN med gyldig JSON på nøyaktig denne formen, ingen annen tekst:
{
  "approved": boolean,
  "findings": [{"severity": "blocker"|"major"|"minor"|"info", "file": "relative/sti.ts"|null, "summary": "..."}]
}
"blocker" og "major" stopper endringen. Bruk "minor" eller "info" bare for funn som trygt kan vente.`;

/**
 * Største diff (tegn) som sendes til gjennomgang. En større diff avvises i stedet for å
 * kuttes: en gjennomgang av en del av diffen kan ikke godkjenne helheten.
 */
export const MAX_REVIEW_DIFF_CHARS = 100_000;

/** Alvorlighetsgrader som stopper en endring, uansett hva `approved` sier. */
export const BLOCKING_SEVERITIES: ReadonlySet<ReviewFinding['severity']> = new Set([
  'blocker',
  'major',
]);

/** Diffen til gjennomgang kunne ikke hentes fullstendig. */
export class ReviewDiffError extends Error {}

/**
 * Flagg som gjør at diffen viser det som faktisk ligger i commitene: `--text` overstyrer
 * `-diff`/`binary` i .gitattributes (også `.git/info/attributes`, som agenten kan
 * skrive), og textconv, eksterne diff-programmer, rename-sammenslåing og
 * `diff.ignoreSubmodules` er av. Kjøres med inspectionGitEnv() (ingen replace-objekter).
 */
export const FAITHFUL_DIFF_FLAGS: readonly string[] = [
  '--text',
  '--no-textconv',
  '--no-ext-diff',
  '--no-renames',
  '--ignore-submodules=none',
  '--no-relative',
  '--no-color',
];

/**
 * Diffen gjennomgangen ser: `<baseSha> <headSha>`. Uten `baseSha` faller den tilbake til
 * `origin/<baseBranch>...<headSha>`, som agenten kan flytte.
 *
 * Fail closed: git-feil, tidsavbrudd eller output som kan være avkortet kaster
 * ReviewDiffError, så en gjennomgang aldri godkjenner en ufullstendig diff.
 */
export async function diffAgainstBase(
  config: OrchestratorConfig,
  worktreePath: string,
  baseBranch: string,
  baseSha?: string,
  headSha = 'HEAD'
): Promise<string> {
  const range = baseSha !== undefined ? [baseSha, headSha] : [`origin/${baseBranch}...${headSha}`];
  const res = await runCommand(
    ['git', ...GIT_SAFETY_ARGS, 'diff', ...FAITHFUL_DIFF_FLAGS, ...range, '--'],
    {
      cwd: worktreePath,
      repoRoot: worktreePath,
      timeoutMs: 30_000,
      readOnly: true,
      env: inspectionGitEnv(),
    }
  );
  if (!res.ok || res.timedOut) {
    throw new ReviewDiffError(
      `git diff for gjennomgang feilet (exit ${res.exitCode ?? 'n/a'}${res.timedOut ? ', tidsavbrudd' : ''}): ${res.stderr.trim().slice(0, 300)}`
    );
  }
  if (res.stdoutTruncated === true) {
    throw new ReviewDiffError(
      'Diffen er større enn fangstgrensen og kan ikke gjennomgås i sin helhet.'
    );
  }
  return res.stdout;
}

/** En gjennomgang som avviser med ett blocker-funn. Brukes for alt som ikke er et gyldig svar. */
export function rejectedReview(reviewer: ReviewerName, summary: string, raw = ''): ReviewResult {
  return {
    reviewer,
    approved: false,
    findings: [{ severity: 'blocker', file: null, summary }],
    raw,
  };
}

/**
 * Sjekker diffen før den sendes til en gjennomgangsleverandør. Returnerer en avvisning
 * når diffen er tom eller større enn MAX_REVIEW_DIFF_CHARS, ellers null.
 */
export function rejectUnreviewableDiff(reviewer: ReviewerName, diff: string): ReviewResult | null {
  if (diff.trim() === '') {
    return rejectedReview(reviewer, 'Ingen endringer funnet i worktreet (tom diff).');
  }
  if (diff.length > MAX_REVIEW_DIFF_CHARS) {
    return rejectedReview(
      reviewer,
      `Diffen er for stor til å gjennomgås i sin helhet (${diff.length} tegn, grense ${MAX_REVIEW_DIFF_CHARS}). Gjør endringen mindre eller del oppgaven.`
    );
  }
  return null;
}

function buildReviewPrompt(contract: TaskContract, plan: TaskPlan, diff: string): string {
  return [
    `Du er en uavhengig kodegjennomgangs-agent. Du har IKKE selv skrevet denne koden.`,
    `Gjennomgå diffen under opp mot målet og akseptansekriteriene. Se etter feil,`,
    `sikkerhetsproblemer, brudd på scope, og avvik fra planen. Vær konkret — vis til fil/linje`,
    `der det er mulig i "summary".`,
    ``,
    `Mål: ${contract.goal}`,
    `Akseptansekriterier: ${contract.acceptanceCriteria.join('; ')}`,
    `Plan som skulle følges: ${plan.summary}`,
    `Tillatte filstier: ${contract.scope.allowedPaths.join(', ')}`,
    contract.scope.disallowedPaths.length > 0
      ? `Forbudte filstier: ${contract.scope.disallowedPaths.join(', ')}`
      : '',
    ``,
    `approved skal være false dersom det finnes minst ett "blocker"- eller "major"-funn,`,
    `eller dersom diffen tydelig ikke oppfyller akseptansekriteriene.`,
    ``,
    REVIEW_JSON_SCHEMA_HINT,
    ``,
    `--- DIFF (git diff <base-commit> HEAD, base fra origin/${contract.git.baseBranch}) ---`,
    diff,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Velger første tilgjengelige leverandør fra kontraktens prioriterte liste. Returnerer null
 * når ingen er tilgjengelig: kalleren må håndtere det eksplisitt.
 */
export function pickReviewer<T extends string>(
  allowed: readonly T[],
  available: ReadonlySet<string>
): T | null {
  return pickProvider(allowed, available);
}

export { normalizeSeverity };

/** ReviewResult fra et skjemavalidert svar. */
function toReviewResult(
  reviewer: ReviewerName,
  value: z.infer<typeof reviewSchema>,
  raw: string
): ReviewResult {
  return { reviewer, approved: value.approved, findings: value.findings, raw };
}

/**
 * Tolker et gjennomgangssvar fra tekst. Fail closed: svar uten gyldig JSON eller med feil
 * form gir en avvisning med et blocker-funn. Alvorlighetsgrader normaliseres (`critical` →
 * `blocker`, `high` → `major`, ukjent → `blocker`).
 */
export function parseReviewResult(reviewer: ReviewerName, resultText: string): ReviewResult {
  try {
    const value = parseStructured(reviewSchema, { text: resultText, structured: undefined });
    return toReviewResult(reviewer, value, resultText);
  } catch (err) {
    if (!(err instanceof StructuredOutputError)) throw err;
    return rejectedReview(reviewer, `Gjennomgangsresultatet: ${err.message}`, resultText);
  }
}

export type ReviewerName = Exclude<ProviderName, 'github'>;

/**
 * Felles for primær og sekundær gjennomgang: henter diffen mellom de sjekkede commitene,
 * avviser tom eller for stor diff, og kaller leverandøren i runneren med worktreet
 * skrivebeskyttet (T9). Gemini får bare teksten. Svaret valideres med zod.
 *
 * Kaster ProviderUnavailableError, ProviderCallError og StructuredOutputError: et kall
 * som feiler, er ikke en avvisning av koden, og pipelinen prøver steget på nytt.
 */
export async function runReview(
  ctx: CallContext,
  role: 'review' | 'secondary_review',
  reviewer: ReviewerName,
  contract: TaskContract,
  worktreePath: string,
  buildPrompt: (diff: string) => string,
  baseSha?: string,
  headSha = 'HEAD'
): Promise<ReviewResult> {
  let diff: string;
  try {
    diff = await diffAgainstBase(
      ctx.config,
      worktreePath,
      contract.git.baseBranch,
      baseSha,
      headSha
    );
  } catch (err) {
    if (!(err instanceof ReviewDiffError)) throw err;
    return rejectedReview(reviewer, err.message);
  }
  const unreviewable = rejectUnreviewableDiff(reviewer, diff);
  if (unreviewable) return unreviewable;

  const { value, response } = await callStructured(
    ctx,
    reviewer,
    { role, prompt: buildPrompt(diff), cwd: worktreePath, jsonSchema: REVIEW_JSON_SCHEMA },
    reviewSchema
  );
  const raw =
    response.text.trim() !== '' ? response.text : JSON.stringify(response.structured ?? null);
  return toReviewResult(reviewer, value, raw);
}

/**
 * Uavhengig kodegjennomgang av diffen, steg 5. Leverandøren velges fra
 * contract.constraints.reviewers i prioritert rekkefølge, blant dem som er tilgjengelige
 * der de kjører (CLI-ene i runneren, Gemini via API). Gjennomgangen ser bare diffen, ikke
 * implementererens egen oppsummering. Kaster ProviderUnavailableError når ingen av de
 * tillatte leverandørene finnes.
 */
export async function reviewCode(
  ctx: CallContext,
  contract: TaskContract,
  plan: TaskPlan,
  worktreePath: string,
  baseSha?: string,
  headSha = 'HEAD'
): Promise<ReviewResult> {
  const available = await availableProviders(ctx.config, ctx.runner);
  const reviewer = pickReviewer(contract.constraints.reviewers, available);
  if (!reviewer) {
    throw new ProviderUnavailableError(
      `Ingen av de tillatte gjennomgangsleverandørene (${contract.constraints.reviewers.join(', ')}) er tilgjengelig. Kjør "doctor" for detaljer.`
    );
  }
  return runReview(
    ctx,
    'review',
    reviewer,
    contract,
    worktreePath,
    (diff) => buildReviewPrompt(contract, plan, diff),
    baseSha,
    headSha
  );
}

/** True når minst ett funn er `blocker` eller `major`. Da stoppes endringen selv om `approved` er true. */
export function reviewHasBlockers(review: ReviewResult): boolean {
  return review.findings.some((f) => BLOCKING_SEVERITIES.has(f.severity));
}

/** Gjennomgangen godkjente og har ingen blokkerende funn. */
export function reviewPassed(review: ReviewResult): boolean {
  return review.approved && !reviewHasBlockers(review);
}
