import { getProvider, availableProviders } from '../providers/registry.js';
import { ProviderUnavailableError } from '../providers/provider.js';
import { callProvider, type CallContext } from './modelCall.js';
import type { TaskContract, TaskPlan } from '../types.js';

export { IMPLEMENTER_DISALLOWED_TOOLS, implementerAllowedTools } from '../providers/claudeTools.js';

/** Ingen av de tillatte implementererne finnes der de skal kjøre. */
export class NoImplementerAvailableError extends ProviderUnavailableError {
  constructor(message: string) {
    super(message);
    this.name = 'NoImplementerAvailableError';
  }
}

export type ImplementerName = TaskContract['constraints']['allowedImplementers'][number];

export interface ImplementationOutcome {
  ok: boolean;
  implementer: ImplementerName;
  summary: string;
  stderrTail: string;
  timedOut?: boolean;
}

export function buildImplementationPrompt(
  contract: TaskContract,
  plan: TaskPlan,
  feedback?: string
): string {
  return [
    `Implementer denne planen i din nåværende arbeidskatalog (en isolert git worktree).`,
    `Endre KUN filer innenfor: ${contract.scope.allowedPaths.join(', ')}.`,
    contract.scope.disallowedPaths.length > 0
      ? `Rør ALDRI: ${contract.scope.disallowedPaths.join(', ')}.`
      : '',
    contract.scope.immutablePaths.length > 0
      ? `Eksisterende filer som matcher disse mønstrene skal IKKE endres eller slettes (nye filer er lov): ${contract.scope.immutablePaths.join(', ')}.`
      : '',
    `Manifester, låsefiler og bygg-/test-/lintkonfigurasjon (package.json, lockfiler, tsconfig, vitest/jest/eslint-konfig, Dockerfile o.l.) er beskyttet${
      contract.scope.allowProtectedPaths.length > 0
        ? `; bare disse kan endres: ${contract.scope.allowProtectedPaths.join(', ')}`
        : ' og skal ikke endres'
    }. Agent-, CI-, IDE- og hook-konfigurasjon og hemmelighetsfiler kan aldri endres.`,
    `Mål: ${contract.goal}`,
    `Plan: ${plan.summary}`,
    `Steg: ${plan.steps.map((s) => `${s.order}. ${s.description}`).join(' | ')}`,
    `Akseptansekriterier som må oppfylles: ${contract.acceptanceCriteria.join('; ')}`,
    feedback
      ? `Dette er et NYTT FORSØK. Forrige forsøk feilet. Rett følgende konkret:\n${feedback}`
      : '',
    `Ikke commit. Orkestratoren committer alle endringer i worktreet når du er ferdig, og sjekker dem mot scope før noe annet skjer.`,
    `Ikke push. Ikke opprett pull request. Det gjør orkestratoren.`,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * De tillatte implementererne som kan brukes der runneren kjører, i prioritert rekkefølge, og
 * hvorfor de andre ikke kan det. Gjør ingen modellkall.
 */
export async function usableImplementers(
  ctx: CallContext,
  contract: TaskContract
): Promise<{ usable: ImplementerName[]; skipped: { name: ImplementerName; reason: string }[] }> {
  if (!ctx.runner) throw new Error('Implementering krever en runner.');
  const available = await availableProviders(ctx.config, ctx.runner);
  const usable: ImplementerName[] = [];
  const skipped: { name: ImplementerName; reason: string }[] = [];
  for (const name of contract.constraints.allowedImplementers) {
    if (!available.has(name) || !getProvider(name, ctx.config).canWrite) {
      skipped.push({
        name,
        reason: ctx.runner.credentialBlocker?.(name) ?? 'CLI-en finnes ikke der agentene kjører.',
      });
      continue;
    }
    const blocker = (await ctx.runner.writeBlocker?.(name)) ?? null;
    if (blocker === null) usable.push(name);
    else skipped.push({ name, reason: blocker });
  }
  return { usable, skipped };
}

function noImplementerError(
  ctx: CallContext,
  contract: TaskContract,
  skipped: readonly string[]
): NoImplementerAvailableError {
  return new NoImplementerAvailableError(
    `Ingen av de tillatte implementeringsleverandørene (${contract.constraints.allowedImplementers.join(', ')}) kan brukes ${ctx.runner?.kind === 'docker' ? 'i sandbox-imaget' : 'på verten'}${skipped.length > 0 ? ` (${skipped.join('; ')})` : ''}. Kjør "doctor" for detaljer.`
  );
}

/**
 * Implementereren som vil bli brukt. Kaster NoImplementerAvailableError når ingen av de
 * tillatte kan brukes. Gjør ingen modellkall.
 */
export async function assertImplementerUsable(
  ctx: CallContext,
  contract: TaskContract
): Promise<ImplementerName> {
  const { usable, skipped } = await usableImplementers(ctx, contract);
  const first = usable[0];
  if (first !== undefined) return first;
  throw noImplementerError(
    ctx,
    contract,
    skipped.map((s) => `${s.name}: ${s.reason}`)
  );
}

/**
 * Implementering, steg 4. Går gjennom contract.constraints.allowedImplementers i
 * prioritert rekkefølge og bruker første leverandør som finnes i runneren (Docker-sandboxen,
 * eller verten med --unsafe-host) og kan skrive. Kan en leverandør likevel ikke startes,
 * prøves neste (F3). Kaster NoImplementerAvailableError når ingen kan brukes. Later aldri
 * som suksess.
 */
export async function implementTask(
  ctx: CallContext,
  contract: TaskContract,
  plan: TaskPlan,
  worktreePath: string,
  feedback?: string
): Promise<ImplementationOutcome> {
  const candidates = await usableImplementers(ctx, contract);
  const prompt = buildImplementationPrompt(contract, plan, feedback);
  const skipped: string[] = [];
  for (const { name, reason } of candidates.skipped) {
    skipped.push(`${name}: ${reason}`);
    ctx.audit?.record('implementer_unavailable', ctx.taskId, { implementer: name, reason });
  }

  for (const candidate of candidates.usable) {
    const res = await callProvider(ctx, candidate, {
      role: 'implement',
      prompt,
      cwd: worktreePath,
    });
    if (res.unavailable) {
      skipped.push(`${candidate}: ${res.errorTail.slice(0, 200)}`);
      ctx.audit?.record('implementer_unavailable', ctx.taskId, {
        implementer: candidate,
        reason: res.errorTail.slice(0, 500),
      });
      continue;
    }
    return {
      ok: res.ok,
      implementer: candidate,
      summary: res.text,
      stderrTail: res.errorTail,
      timedOut: res.timedOut,
    };
  }

  throw noImplementerError(ctx, contract, skipped);
}
