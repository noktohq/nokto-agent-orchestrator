import { runCodex } from '../providers/codex.js';
import { runGemini } from '../providers/gemini.js';
import { runDoctor } from '../providers/detect.js';
import {
  diffAgainstBase,
  parseReviewResult,
  pickReviewer,
  rejectedReview,
  rejectUnreviewableDiff,
  REVIEW_JSON_SCHEMA_HINT,
  ReviewDiffError,
} from './reviewer.js';
import type { OrchestratorConfig } from '../config.js';
import type { ProviderName, ReviewResult, TaskContract, TaskPlan } from '../types.js';

/**
 * Avgjør om en sekundær kontrollagent (Codex/Gemini) skal brukes (steg 6):
 *  - Claude var implementerende agent. Primærgjennomgangen kan da ha vært Claude selv,
 *    og en annen leverandør skal se diffen før PR. Er sekundærgjennomgangen ikke
 *    tilgjengelig, stopper pipelinen oppgaven når `requireIndependentReview` er på.
 *  - Primærgjennomgangen fant "major"-funn. Forsøket feiler uansett (major blokkerer),
 *    men en andre vurdering gir implementereren bedre tilbakemelding til neste forsøk.
 */
export function needsSecondaryReview(
  implementer: ProviderName,
  primaryReview: ReviewResult
): boolean {
  if (implementer === 'claude') return true;
  return primaryReview.findings.some((f) => f.severity === 'major');
}

function buildSecondaryReviewPrompt(contract: TaskContract, plan: TaskPlan, diff: string): string {
  return [
    `Du er en sekundær, uavhengig kontrollagent i et multi-agent-system. En annen agent`,
    `har allerede implementert og fått en første kodegjennomgang. Din jobb er å gi en`,
    `uavhengig andre vurdering av diffen — ikke stol blindt på at forrige gjennomgang var riktig.`,
    ``,
    `Mål: ${contract.goal}`,
    `Akseptansekriterier: ${contract.acceptanceCriteria.join('; ')}`,
    `Plan som skulle følges: ${plan.summary}`,
    `Tillatte filstier: ${contract.scope.allowedPaths.join(', ')}`,
    contract.scope.disallowedPaths.length > 0
      ? `Forbudte filstier: ${contract.scope.disallowedPaths.join(', ')}`
      : '',
    ``,
    `approved skal være false dersom det finnes minst ett "blocker"- eller "major"-funn.`,
    `Du har KUN lesetilgang — ikke gjør endringer.`,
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
 * Sekundær kontrollagent — steg 6 i arbeidsflyten. Leverandøren velges fra
 * contract.constraints.secondaryReviewers i prioritert rekkefølge (standard:
 * Codex, deretter Gemini når Codex-CLI-en ikke er installert). Begge er reelt
 * lesende: Codex kjøres alltid med sandbox "read-only", og Gemini kalles via
 * API og mottar KUN diff-teksten — sekundærgjennomgangen skal aldri kunne
 * endre filer. Returnerer null (ikke en falsk "approved") dersom ingen av de
 * tillatte leverandørene er tilgjengelig — kalleren må håndtere det eksplisitt
 * i stedet for å anta suksess.
 */
export async function secondaryReviewCode(
  config: OrchestratorConfig,
  contract: TaskContract,
  plan: TaskPlan,
  worktreePath: string,
  baseSha?: string,
  headSha = 'HEAD'
): Promise<ReviewResult | null> {
  const doctor = await runDoctor(config);
  const available = new Set(doctor.filter((d) => d.available).map((d) => d.provider));
  const reviewer = pickReviewer(contract.constraints.secondaryReviewers, available);
  if (!reviewer) return null;

  let diff: string;
  try {
    diff = await diffAgainstBase(config, worktreePath, contract.git.baseBranch, baseSha, headSha);
  } catch (err) {
    if (!(err instanceof ReviewDiffError)) throw err;
    return rejectedReview(reviewer, err.message);
  }
  const unreviewable = rejectUnreviewableDiff(reviewer, diff);
  if (unreviewable) return unreviewable;

  const prompt = buildSecondaryReviewPrompt(contract, plan, diff);

  if (reviewer === 'gemini') {
    const outcome = await runGemini(prompt, config, { jsonOutput: true });
    if (!outcome.ok) {
      return rejectedReview(
        'gemini',
        `Sekundær Gemini-gjennomgang feilet: ${outcome.stderrTail || 'ukjent feil'}`,
        outcome.resultText
      );
    }
    return parseReviewResult('gemini', outcome.resultText);
  }

  const res = await runCodex(prompt, config, {
    cwd: worktreePath,
    repoRoot: config.repoRoot,
    sandboxOverride: 'read-only',
  });

  if (!res.ok) {
    return rejectedReview(
      'codex',
      `Sekundær Codex-gjennomgang feilet: ${res.stderrTail || 'ukjent feil'}`,
      res.finalMessage || res.stdoutTail
    );
  }

  return parseReviewResult('codex', res.finalMessage || res.stdoutTail);
}
