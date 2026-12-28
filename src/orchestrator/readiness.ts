import { availableProviders } from '../providers/registry.js';
import { ProviderUnavailableError } from '../providers/provider.js';
import { assertImplementerUsable } from './implementer.js';
import { PLANNER_PROVIDER } from './planner.js';
import { pickReviewer } from './reviewer.js';
import type { CallContext } from './modelCall.js';
import type { OrchestratorConfig } from '../config.js';
import type { SandboxReport } from '../sandbox/docker.js';
import type { TaskContract } from '../types.js';

/**
 * Stopper før planleggingen, som koster penger, når oppgaven uansett ikke kan nå en PR med
 * leverandørene som finnes: planleggeren, en brukbar implementerer, en primær gjennomgang og,
 * med `requireIndependentReview`, en gjennomgang fra en annen leverandør enn implementereren.
 * Uten sjekken vises en manglende uavhengig gjennomgang først etter betalt planlegging,
 * implementering og gjennomgang.
 *
 * Gjør ingen modellkall, og endrer ikke vaktene: reviewAttempt krever fortsatt en uavhengig
 * gjennomgang av den ferdige endringen. Kaster ProviderUnavailableError (kan gjenopptas).
 */
export async function assertTaskReady(ctx: CallContext, contract: TaskContract): Promise<void> {
  const { reviewers, secondaryReviewers, requireIndependentReview } = contract.constraints;
  const available = await availableProviders(ctx.config, ctx.runner);
  const missing = (what: string): ProviderUnavailableError =>
    new ProviderUnavailableError(`${what} Ingen modellkall er gjort. Kjør "doctor" for detaljer.`);

  if (!available.has(PLANNER_PROVIDER)) {
    const why = ctx.runner?.credentialBlocker?.(PLANNER_PROVIDER);
    throw missing(
      `Planleggingen krever ${PLANNER_PROVIDER}, som ikke er tilgjengelig.${why ? ` ${why}` : ''}`
    );
  }
  const implementer = await assertImplementerUsable(ctx, contract);
  const primary = pickReviewer(reviewers, available);
  if (primary === null) {
    throw missing(
      `Ingen av de tillatte gjennomgangsleverandørene (${reviewers.join(', ')}) er tilgjengelig.`
    );
  }
  if (!requireIndependentReview || primary !== implementer) return;
  // Implementereren er her claude, som aldri kan stå i secondaryReviewers. En sekundær
  // leverandør er derfor alltid uavhengig.
  if (pickReviewer(secondaryReviewers, available) !== null) return;
  throw missing(
    `Ingen uavhengig gjennomgang er mulig: ${implementer} implementerer og er også primær gjennomgang, og ingen annen leverandør i secondaryReviewers (${secondaryReviewers.join(', ')}) er tilgjengelig. Sett en nøkkel for Codex eller Gemini.`
  );
}

export interface ReadinessReport {
  /** Kan en kontrakt med standardverdier kjøres i sandboxen fra plan til PR? */
  ready: boolean;
  /** Implementereren og den uavhengige gjennomgangen en slik kontrakt får, eller null. */
  implementer: 'codex' | 'claude' | null;
  independentReviewer: 'claude' | 'codex' | 'gemini' | null;
  problems: string[];
}

/**
 * For `doctor`: det samme som assertTaskReady sjekker, regnet ut fra sandbox-rapporten for en
 * kontrakt uten egne leverandørlister, pluss GITHUB_TOKEN. Gjør ingen modellkall og sier
 * ingenting om nøklene er gyldige.
 */
export function describeReadiness(
  config: Pick<OrchestratorConfig, 'geminiApiKey' | 'githubToken'>,
  sandbox: SandboxReport
): ReadinessReport {
  const problems: string[] = [];
  const usable = (cli: 'claude' | 'codex'): boolean =>
    sandbox.agents[cli] !== null && sandbox.credentialBlocker[cli] === null;
  const gemini = config.geminiApiKey !== undefined;
  let implementer: ReadinessReport['implementer'] = null;
  let independentReviewer: ReadinessReport['independentReviewer'] = null;

  if (!sandbox.available) {
    problems.push(`Sandboxen er utilgjengelig: ${sandbox.detail}`);
  } else if (!usable('claude')) {
    problems.push(
      `Planleggingen krever claude: ${sandbox.credentialBlocker.claude ?? 'CLI-en finnes ikke i sandbox-imaget.'}`
    );
  } else {
    implementer = usable('codex') && sandbox.codexWriteBlocker === null ? 'codex' : 'claude';
    if (implementer === 'codex') independentReviewer = 'claude';
    else if (usable('codex')) independentReviewer = 'codex';
    else if (gemini) independentReviewer = 'gemini';
    else {
      problems.push(
        `Ingen uavhengig gjennomgang er mulig når claude implementerer: sett GEMINI_API_KEY eller gjør codex tilgjengelig (${sandbox.credentialBlocker.codex ?? 'CLI-en finnes ikke i sandbox-imaget.'})`
      );
    }
  }
  if (config.githubToken === undefined) {
    problems.push('GITHUB_TOKEN er ikke satt: basegrenen kan ikke sjekkes, og ingen PR opprettes.');
  }
  return { ready: problems.length === 0, implementer, independentReviewer, problems };
}
