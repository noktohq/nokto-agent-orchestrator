import { availableProviders } from '../providers/registry.js';
import { pickReviewer, REVIEW_JSON_SCHEMA_HINT, runReview } from './reviewer.js';
import type { CallContext } from './modelCall.js';
import type { ProviderName, ReviewResult, TaskContract, TaskPlan } from '../types.js';

/**
 * Avgjør om sekundær kontroll skal kjøres (steg 6). Ingen leverandørnavn her: regelen
 * følger kontrakten.
 *
 * - Implementereren står også i listen over primære gjennomgåere. Primærgjennomgangen kan
 *   da ha vært implementereren selv, og en annen leverandør skal se diffen før PR. Er
 *   sekundær kontroll ikke tilgjengelig, stopper pipelinen oppgaven når
 *   `requireIndependentReview` er på.
 * - Primærgjennomgangen fant "major"-funn. Forsøket feiler uansett (major blokkerer), men en
 *   andre vurdering gir implementereren bedre tilbakemelding til neste forsøk.
 */
export function needsSecondaryReview(
  contract: TaskContract,
  implementer: ProviderName,
  primaryReview: ReviewResult
): boolean {
  if ((contract.constraints.reviewers as readonly string[]).includes(implementer)) return true;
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
 * Sekundær kontroll, steg 6. Leverandøren velges fra contract.constraints.secondaryReviewers
 * i prioritert rekkefølge. CLI-ene kjører i runneren med worktreet skrivebeskyttet, Gemini
 * får bare teksten. Returnerer null (ikke en falsk godkjenning) når ingen av de tillatte
 * leverandørene er tilgjengelig. Et kall som feiler, kaster (se runReview).
 */
export async function secondaryReviewCode(
  ctx: CallContext,
  contract: TaskContract,
  plan: TaskPlan,
  worktreePath: string,
  baseSha?: string,
  headSha = 'HEAD'
): Promise<ReviewResult | null> {
  const available = await availableProviders(ctx.config, ctx.runner);
  const reviewer = pickReviewer(contract.constraints.secondaryReviewers, available);
  if (!reviewer) return null;
  return runReview(
    ctx,
    'secondary_review',
    reviewer,
    contract,
    worktreePath,
    (diff) => buildSecondaryReviewPrompt(contract, plan, diff),
    baseSha,
    headSha
  );
}
