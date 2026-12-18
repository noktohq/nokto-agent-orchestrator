import { z } from 'zod';
import { runClaude } from '../providers/claude.js';
import { runGemini } from '../providers/gemini.js';
import { runDoctor } from '../providers/detect.js';
import { runCommand } from '../providers/exec.js';
import { GIT_SAFETY_ARGS, inspectionGitEnv } from '../security/gitIntegrity.js';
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
export function rejectedReview(
  reviewer: Exclude<ProviderName, 'github'>,
  summary: string,
  raw = ''
): ReviewResult {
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
export function rejectUnreviewableDiff(
  reviewer: Exclude<ProviderName, 'github'>,
  diff: string
): ReviewResult | null {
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
 * Velger første faktisk tilgjengelige gjennomgangsleverandør fra kontraktens
 * prioriterte liste (samme mønster som allowedImplementers i implementer.ts).
 * Returnerer null dersom ingen er tilgjengelig — kalleren må håndtere det
 * eksplisitt i stedet for å anta at en leverandør finnes.
 */
export function pickReviewer<T extends ProviderName>(
  allowed: readonly T[],
  available: ReadonlySet<ProviderName>
): T | null {
  return allowed.find((r) => available.has(r)) ?? null;
}

const rawFindingSchema = z.object({
  severity: z.string().min(1),
  file: z.string().nullable().optional(),
  summary: z.string().min(1),
});

const rawReviewSchema = z.object({
  approved: z.boolean(),
  findings: z.array(rawFindingSchema),
});

const SEVERITY_ALIASES: Readonly<Record<string, ReviewFinding['severity']>> = {
  blocker: 'blocker',
  critical: 'blocker',
  fatal: 'blocker',
  severe: 'blocker',
  major: 'major',
  high: 'major',
  error: 'major',
  medium: 'major',
  moderate: 'major',
  minor: 'minor',
  low: 'minor',
  warning: 'minor',
  info: 'info',
  informational: 'info',
  note: 'info',
  nit: 'info',
  suggestion: 'info',
};

/**
 * Normaliserer alvorlighetsgraden. Ukjente verdier blir `blocker`: et funn revieweren
 * ikke har klassifisert etter skjemaet, regnes ikke som trygt.
 */
export function normalizeSeverity(raw: string): ReviewFinding['severity'] {
  return SEVERITY_ALIASES[raw.trim().toLowerCase()] ?? 'blocker';
}

/** Kandidater for JSON-svaret: hele teksten, kodeblokker, og fra første `{` til siste `}`. */
function jsonCandidates(text: string): string[] {
  const trimmed = text.trim();
  const out = [trimmed];
  for (const m of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) {
    if (m[1] !== undefined) out.push(m[1].trim());
  }
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first >= 0 && last > first) out.push(trimmed.slice(first, last + 1));
  return out;
}

/**
 * Tolker svaret fra en gjennomgangsleverandør. Fail closed: svar uten gyldig JSON, med
 * feil form (zod) eller med funn som ikke er objekter, gir en avvisning med et
 * blocker-funn. Alvorlighetsgrader normaliseres (`critical` → `blocker`, `high` →
 * `major`, ukjent → `blocker`).
 */
export function parseReviewResult(
  reviewer: Exclude<ProviderName, 'github'>,
  resultText: string
): ReviewResult {
  let shapeError: string | null = null;
  for (const candidate of jsonCandidates(resultText)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    const result = rawReviewSchema.safeParse(parsed);
    if (!result.success) {
      shapeError = result.error.issues
        .slice(0, 3)
        .map((i) => `${i.path.join('.') || '(rot)'}: ${i.message}`)
        .join('; ');
      continue;
    }
    return {
      reviewer,
      approved: result.data.approved,
      findings: result.data.findings.map((f) => ({
        severity: normalizeSeverity(f.severity),
        file: f.file ?? null,
        summary: f.summary,
      })),
      raw: resultText,
    };
  }
  return rejectedReview(
    reviewer,
    shapeError !== null
      ? `Gjennomgangsresultatet har feil form (${shapeError}).`
      : 'Fant ingen gyldig JSON i gjennomgangsresultatet.',
    resultText
  );
}

/**
 * Uavhengig kodegjennomgang av diffen produsert i worktreet — steg 5 i
 * arbeidsflyten. Gjennomgangsleverandøren velges fra
 * contract.constraints.reviewers i prioritert rekkefølge (standard: Claude,
 * deretter Gemini når Claude-CLI-en ikke er tilgjengelig). Begge er reelt
 * lesende: Claude kjøres med permission-mode "plan" (ingen filendringer), og
 * Gemini kalles via API og mottar KUN diff-teksten — den kan strukturelt sett
 * aldri røre filer. Gjennomgangen ser KUN på selve diffen — ikke
 * implementerings-agentens egen oppsummering — slik at den er reelt uavhengig.
 */
export async function reviewCode(
  config: OrchestratorConfig,
  contract: TaskContract,
  plan: TaskPlan,
  worktreePath: string,
  baseSha?: string,
  headSha = 'HEAD'
): Promise<ReviewResult> {
  const doctor = await runDoctor(config);
  const available = new Set(doctor.filter((d) => d.available).map((d) => d.provider));
  const reviewer = pickReviewer(contract.constraints.reviewers, available);

  if (!reviewer) {
    return rejectedReview(
      contract.constraints.reviewers[0] ?? 'claude',
      `Ingen av de tillatte gjennomgangsleverandørene (${contract.constraints.reviewers.join(', ')}) er tilgjengelig. Kjør "doctor" for detaljer.`
    );
  }

  let diff: string;
  try {
    diff = await diffAgainstBase(config, worktreePath, contract.git.baseBranch, baseSha, headSha);
  } catch (err) {
    if (!(err instanceof ReviewDiffError)) throw err;
    return rejectedReview(reviewer, err.message);
  }
  const unreviewable = rejectUnreviewableDiff(reviewer, diff);
  if (unreviewable) return unreviewable;

  const prompt = buildReviewPrompt(contract, plan, diff);

  if (reviewer === 'gemini') {
    const outcome = await runGemini(prompt, config, { jsonOutput: true });
    if (!outcome.ok) {
      return rejectedReview(
        'gemini',
        `Kodegjennomgang (gemini) feilet: ${outcome.stderrTail || 'ukjent feil'}`,
        outcome.resultText
      );
    }
    return parseReviewResult('gemini', outcome.resultText);
  }

  const outcome = await runClaude(prompt, config, {
    cwd: config.repoRoot,
    repoRoot: config.repoRoot,
    permissionMode: 'plan',
  });

  if (!outcome.ok) {
    return rejectedReview(
      'claude',
      `Kodegjennomgang feilet: ${outcome.stderrTail || 'ukjent feil'}`,
      outcome.resultText
    );
  }

  return parseReviewResult('claude', outcome.resultText);
}

/** True når minst ett funn er `blocker` eller `major`. Da stoppes endringen selv om `approved` er true. */
export function reviewHasBlockers(review: ReviewResult): boolean {
  return review.findings.some((f) => BLOCKING_SEVERITIES.has(f.severity));
}

/** Gjennomgangen godkjente og har ingen blokkerende funn. */
export function reviewPassed(review: ReviewResult): boolean {
  return review.approved && !reviewHasBlockers(review);
}
