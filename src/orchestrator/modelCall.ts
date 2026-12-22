import type { z } from 'zod';
import { getProvider } from '../providers/registry.js';
import {
  parseStructured,
  ProviderCallError,
  ProviderUnavailableError,
  type ModelProviderName,
  type ProviderResponse,
  type ProviderRole,
} from '../providers/provider.js';
import type { AuditLog } from '../audit.js';
import type { Runner } from '../sandbox/runner.js';
import type { OrchestratorConfig } from '../config.js';
import type { TaskUsage } from '../types.js';

/** Oppgaven ble kansellert (CLI `cancel`, MCP `cancel_task`). */
export class TaskCancelledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TaskCancelledError';
  }
}

/** Oppgavens tidsfrist (`constraints.timeoutMinutes`) er nådd. */
export class DeadlineExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeadlineExceededError';
  }
}

/** Oppgavens budsjett (`constraints.maxCostUsd`) er brukt opp. */
export class BudgetExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BudgetExceededError';
  }
}

export function emptyUsage(): TaskUsage {
  return { costUsd: 0, calls: 0, unpricedCalls: 0, inputTokens: 0, outputTokens: 0 };
}

/** Standard intervall for å lese kanselleringsflagget fra disk mens et kall kjører. */
export const DEFAULT_CANCEL_POLL_MS = 500;

export interface TaskRunOptions {
  taskId: string;
  /** Frist for denne kjøringen i minutter (`constraints.timeoutMinutes`). */
  timeoutMinutes: number;
  /** Budsjett for hele oppgaven (`constraints.maxCostUsd`). Utelatt: ingen grense. */
  maxCostUsd?: number;
  /** Bruk fra tidligere kjøringer. Oppdateres på stedet. */
  usage: TaskUsage;
  /** Leser kanselleringsflagget (fra disk: en annen prosess kan sette det). */
  isCancelled: () => boolean;
  /** Kalles etter hver registrerte bruk, så totalen lagres. */
  onUsage?: () => void;
  cancelPollMs?: number;
  now?: () => number;
}

type StopReason = 'cancelled' | 'deadline';

/**
 * Kansellering, tidsfrist og budsjett for én kjøring (`run` eller `resume`) av en oppgave.
 *
 * - Kanselleringsflagget leses fra disk hvert `cancelPollMs`. Settes det, avbrytes
 *   signalet, og prosessgruppen eller containeren som kjører, stoppes (exec.ts, docker.ts).
 * - Fristen gjelder hele kjøringen: alle agentkall og verifiseringskommandoer får høyst
 *   gjenstående tid. Når den er nådd, avbrytes signalet på samme måte.
 * - Budsjettet sjekkes før hvert kall, og Claude får `--max-budget-usd` lik det som er igjen.
 */
export class TaskRun {
  private readonly controller = new AbortController();
  private reason: StopReason | null = null;
  private readonly pollTimer: NodeJS.Timeout;
  private readonly deadlineTimer: NodeJS.Timeout;
  private readonly now: () => number;
  readonly deadlineAt: number;

  constructor(private readonly opts: TaskRunOptions) {
    this.now = opts.now ?? Date.now;
    this.deadlineAt = this.now() + opts.timeoutMinutes * 60_000;
    this.pollTimer = setInterval(() => {
      if (this.safeIsCancelled()) this.stop('cancelled');
    }, opts.cancelPollMs ?? DEFAULT_CANCEL_POLL_MS);
    this.pollTimer.unref();
    this.deadlineTimer = setTimeout(
      () => this.stop('deadline'),
      Math.max(0, this.deadlineAt - this.now())
    );
    this.deadlineTimer.unref();
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get usage(): TaskUsage {
    return this.opts.usage;
  }

  private safeIsCancelled(): boolean {
    try {
      return this.opts.isCancelled();
    } catch {
      return false;
    }
  }

  private stop(reason: StopReason): void {
    if (this.reason !== null) return;
    this.reason = reason;
    this.controller.abort();
  }

  private stopError(): Error {
    return this.reason === 'deadline'
      ? new DeadlineExceededError(
          `Tidsfristen for oppgave "${this.opts.taskId}" (${this.opts.timeoutMinutes} min) er nådd.`
        )
      : new TaskCancelledError(`Oppgave "${this.opts.taskId}" ble kansellert.`);
  }

  remainingMs(): number {
    return Math.max(0, this.deadlineAt - this.now());
  }

  /** Gjenstående budsjett i USD, eller undefined uten budsjett. */
  remainingBudgetUsd(): number | undefined {
    if (this.opts.maxCostUsd === undefined) return undefined;
    return Math.max(0, this.opts.maxCostUsd - this.opts.usage.costUsd);
  }

  /** Kaster når oppgaven er kansellert eller fristen er nådd. */
  checkStopped(): void {
    if (this.reason === null && this.safeIsCancelled()) this.stop('cancelled');
    if (this.reason === null && this.remainingMs() <= 0) this.stop('deadline');
    if (this.reason !== null) throw this.stopError();
  }

  /**
   * Som checkStopped, og kaster i tillegg når budsjettet er brukt opp. Kalles før hvert
   * modellkall: steg uten modellkall (verifisering, push) stoppes ikke av budsjettet.
   */
  check(): void {
    this.checkStopped();
    const budget = this.remainingBudgetUsd();
    if (budget !== undefined && budget <= 0) {
      throw new BudgetExceededError(
        `Budsjettet for oppgave "${this.opts.taskId}" (${this.opts.maxCostUsd} USD) er brukt opp: ${this.opts.usage.costUsd.toFixed(4)} USD.`
      );
    }
  }

  /**
   * Venter på `promise`, men kaster med en gang oppgaven kanselleres eller fristen nås.
   * Kallet som kjører, får samme signal og stoppes der; vi venter ikke på at det rydder.
   */
  async guard<T>(promise: Promise<T>): Promise<T> {
    promise.catch(() => undefined);
    if (this.controller.signal.aborted) throw this.stopError();
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(this.stopError());
      this.controller.signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      return await Promise.race([promise, aborted]);
    } finally {
      if (onAbort) this.controller.signal.removeEventListener('abort', onAbort);
    }
  }

  recordUsage(res: ProviderResponse): void {
    const u = this.opts.usage;
    u.calls += 1;
    if (res.costUsd !== null) u.costUsd += res.costUsd;
    else u.unpricedCalls += 1;
    u.inputTokens += res.inputTokens ?? 0;
    u.outputTokens += res.outputTokens ?? 0;
    this.opts.onUsage?.();
  }

  close(): void {
    clearInterval(this.pollTimer);
    clearTimeout(this.deadlineTimer);
  }
}

export interface CallContext {
  config: OrchestratorConfig;
  /** Der CLI-ene kjører. Påkrevd for alle agentroller i en oppgave. */
  runner?: Runner;
  audit?: AuditLog;
  taskId: string;
  run?: TaskRun;
}

export interface ModelCallRequest {
  role: ProviderRole;
  prompt: string;
  cwd: string;
  jsonSchema?: Record<string, unknown>;
}

function providerTimeoutMs(name: ModelProviderName, config: OrchestratorConfig): number {
  switch (name) {
    case 'claude':
      return config.claudeTimeoutSec * 1000;
    case 'codex':
      return config.codexTimeoutSec * 1000;
    case 'gemini':
      return config.geminiTimeoutSec * 1000;
  }
}

function minDefined(...values: (number | undefined)[]): number | undefined {
  const defined = values.filter((v): v is number => v !== undefined);
  return defined.length > 0 ? Math.min(...defined) : undefined;
}

/**
 * Ett kall til en leverandør. Sjekker kansellering, frist og budsjett før kallet, gir
 * kallet høyst gjenstående tid og budsjett, registrerer bruk og auditerer `provider_call`.
 * Kaster ikke på et mislykket kall: kalleren avgjør hva det betyr.
 */
export async function callProvider(
  ctx: CallContext,
  name: ModelProviderName,
  req: ModelCallRequest
): Promise<ProviderResponse> {
  ctx.run?.check();
  const provider = getProvider(name, ctx.config);
  const timeoutMs = Math.min(
    providerTimeoutMs(name, ctx.config),
    ctx.run?.remainingMs() ?? Number.POSITIVE_INFINITY
  );
  const maxBudgetUsd =
    name === 'claude'
      ? minDefined(ctx.config.claudeMaxBudgetUsd, ctx.run?.remainingBudgetUsd())
      : undefined;

  const call = provider.run({
    role: req.role,
    prompt: req.prompt,
    cwd: req.cwd,
    timeoutMs,
    ...(req.jsonSchema !== undefined ? { jsonSchema: req.jsonSchema } : {}),
    ...(maxBudgetUsd !== undefined ? { maxBudgetUsd } : {}),
    ...(ctx.run !== undefined ? { signal: ctx.run.signal } : {}),
    ...(ctx.runner !== undefined ? { runner: ctx.runner } : {}),
  });
  const res = ctx.run ? await ctx.run.guard(call) : await call;

  ctx.run?.recordUsage(res);
  // P1-4: CLI-versjonen der kallet kjørte (probet én gang per runner). Gemini har ingen CLI.
  const cliVersion =
    name !== 'gemini' && ctx.runner?.agentVersion !== undefined
      ? await ctx.runner.agentVersion(name).catch(() => null)
      : null;
  ctx.audit?.record('provider_call', ctx.taskId, {
    role: req.role,
    provider: name,
    model: res.model,
    cliVersion,
    ok: res.ok,
    unavailable: res.unavailable,
    costUsd: res.costUsd,
    inputTokens: res.inputTokens,
    outputTokens: res.outputTokens,
    durationMs: res.durationMs,
    timedOut: res.timedOut,
    ...(ctx.run !== undefined ? { totalCostUsd: Number(ctx.run.usage.costUsd.toFixed(6)) } : {}),
  });
  // Avbrutt av signalet: kast årsaken (kansellering eller frist), ikke en leverandørfeil.
  if (res.aborted) ctx.run?.checkStopped();
  return res;
}

/**
 * Kall med strukturert svar. Kaster ProviderUnavailableError når leverandøren ikke kan
 * startes, ProviderCallError når kallet feiler, og StructuredOutputError når svaret ikke
 * følger skjemaet. Aldri en stille godkjenning.
 */
export async function callStructured<T>(
  ctx: CallContext,
  name: ModelProviderName,
  req: ModelCallRequest & { jsonSchema: Record<string, unknown> },
  schema: z.ZodType<T>
): Promise<{ value: T; response: ProviderResponse }> {
  const response = await callProvider(ctx, name, req);
  if (response.unavailable) {
    throw new ProviderUnavailableError(
      `${name} er ikke tilgjengelig (${req.role}): ${response.errorTail.slice(0, 300) || 'ukjent årsak'}`
    );
  }
  if (!response.ok) {
    throw new ProviderCallError(
      `${name} (${req.role}) feilet${response.timedOut ? ' (tidsavbrudd)' : ''}: ${response.errorTail.slice(-500) || 'ukjent feil'}`,
      response
    );
  }
  return { value: parseStructured(schema, response), response };
}
