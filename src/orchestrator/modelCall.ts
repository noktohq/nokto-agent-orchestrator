import type { z } from 'zod';
import { getProvider } from '../providers/registry.js';
import {
  emptyResponse,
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

/** Oppgavens budsjett (`constraints.maxCostUsd` eller `maxTotalMinutes`) er brukt opp. */
export class BudgetExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BudgetExceededError';
  }
}

/**
 * Kostnadstaket for denne kjøringen (`maxRunCostUsd`, fra en oppgavekø) er brukt opp.
 * Oppgavens eget budsjett er det ikke, så oppgaven kan gjenopptas.
 */
export class RunBudgetExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RunBudgetExceededError';
  }
}

export function emptyUsage(): TaskUsage {
  return { costUsd: 0, calls: 0, unpricedCalls: 0, inputTokens: 0, outputTokens: 0 };
}

/** Standard intervall for å lese kanselleringsflagget fra disk mens et kall kjører. */
export const DEFAULT_CANCEL_POLL_MS = 500;

/**
 * Så lenge venter vi på at et stoppet kall avslutter, så bruken det rakk å rapportere, blir
 * registrert. Prosessen har fått SIGTERM; kallet telles og auditeres også om den ikke svarer.
 */
export const DEFAULT_STOP_GRACE_MS = 2_000;

export interface TaskRunOptions {
  taskId: string;
  /** Frist for denne kjøringen i minutter (`constraints.timeoutMinutes`). */
  timeoutMinutes: number;
  /** Samlet kjøretid for oppgaven i minutter (`constraints.maxTotalMinutes`). */
  maxTotalMinutes?: number;
  /** Kjøretid fra tidligere kjøringer i millisekunder. */
  priorActiveMs?: number;
  /** Budsjett for hele oppgaven (`constraints.maxCostUsd`). Utelatt: ingen grense. */
  maxCostUsd?: number;
  /** Høyeste kostnad for denne kjøringen alene, uten bruk fra tidligere kjøringer. */
  maxRunCostUsd?: number;
  /** Bruk fra tidligere kjøringer. Oppdateres på stedet. */
  usage: TaskUsage;
  /** Leser kanselleringsflagget (fra disk: en annen prosess kan sette det). */
  isCancelled: () => boolean;
  /** Kalles etter hver registrerte bruk, så totalen lagres. */
  onUsage?: () => void;
  cancelPollMs?: number;
  stopGraceMs?: number;
  now?: () => number;
}

type StopReason = 'cancelled' | 'deadline' | 'total_time';

/**
 * Kansellering, tidsfrist og budsjett for én kjøring (`run` eller `resume`) av en oppgave.
 *
 * - Kanselleringsflagget leses fra disk hvert `cancelPollMs`. Settes det, avbrytes
 *   signalet, og prosessgruppen eller containeren som kjører, stoppes (exec.ts, docker.ts).
 * - Fristen gjelder hele kjøringen: alle agentkall og verifiseringskommandoer får høyst
 *   gjenstående tid. Når den er nådd, avbrytes signalet på samme måte. Med `maxTotalMinutes`
 *   gjelder det som er igjen av oppgavens samlede kjøretid, når det er kortere.
 * - Budsjettet sjekkes før hvert kall, og Claude får `--max-budget-usd` lik det som er igjen.
 *   Med `maxRunCostUsd` gjelder det minste av oppgavens budsjett og kjøringens tak.
 */
export class TaskRun {
  private readonly controller = new AbortController();
  private reason: StopReason | null = null;
  private readonly pollTimer: NodeJS.Timeout;
  private readonly deadlineTimer: NodeJS.Timeout;
  private readonly now: () => number;
  private readonly startedAt: number;
  /** Hvilken grense `deadlineAt` kommer fra. */
  private readonly deadlineReason: 'deadline' | 'total_time';
  readonly deadlineAt: number;
  /** Oppgavens kostnad da kjøringen startet. */
  private readonly startCostUsd: number;

  constructor(private readonly opts: TaskRunOptions) {
    this.now = opts.now ?? Date.now;
    this.startedAt = this.now();
    this.startCostUsd = opts.usage.costUsd;
    const runMs = opts.timeoutMinutes * 60_000;
    const totalLeftMs =
      opts.maxTotalMinutes === undefined
        ? Number.POSITIVE_INFINITY
        : Math.max(0, opts.maxTotalMinutes * 60_000 - (opts.priorActiveMs ?? 0));
    // Like lange: den samlede tiden er brukt opp når kjøringen er over, så `resume` hjelper ikke.
    this.deadlineReason = totalLeftMs <= runMs ? 'total_time' : 'deadline';
    this.deadlineAt = this.startedAt + Math.min(runMs, totalLeftMs);
    this.pollTimer = setInterval(() => {
      if (this.safeIsCancelled()) this.stop('cancelled');
    }, opts.cancelPollMs ?? DEFAULT_CANCEL_POLL_MS);
    this.pollTimer.unref();
    this.deadlineTimer = setTimeout(
      () => this.stop(this.deadlineReason),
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
    switch (this.reason) {
      case 'deadline':
        return new DeadlineExceededError(
          `Tidsfristen for oppgave "${this.opts.taskId}" (${this.opts.timeoutMinutes} min) er nådd.`
        );
      case 'total_time':
        return new BudgetExceededError(
          `Samlet kjøretid for oppgave "${this.opts.taskId}" (${this.opts.maxTotalMinutes} min) er brukt opp.`
        );
      default:
        return new TaskCancelledError(`Oppgave "${this.opts.taskId}" ble kansellert.`);
    }
  }

  /**
   * Oppgavens kjøretid så langt i millisekunder, med tidligere kjøringer. Er oppgaven stoppet fordi
   * den samlede tiden er brukt opp, er svaret minst hele grensen: timeren kan gå av et millisekund
   * før klokken har nådd fristen.
   */
  activeMs(): number {
    return Math.max(
      this.reason === 'total_time' ? (this.opts.maxTotalMinutes ?? 0) * 60_000 : 0,
      (this.opts.priorActiveMs ?? 0) + Math.max(0, this.now() - this.startedAt)
    );
  }

  remainingMs(): number {
    return Math.max(0, this.deadlineAt - this.now());
  }

  /** Kostnaden for denne kjøringen så langt. */
  runCostUsd(): number {
    return this.opts.usage.costUsd - this.startCostUsd;
  }

  /** Gjenstående budsjett i USD, for oppgaven og kjøringen, eller undefined uten budsjett. */
  remainingBudgetUsd(): number | undefined {
    const left = minDefined(
      this.opts.maxCostUsd === undefined
        ? undefined
        : this.opts.maxCostUsd - this.opts.usage.costUsd,
      this.opts.maxRunCostUsd === undefined
        ? undefined
        : this.opts.maxRunCostUsd - this.runCostUsd()
    );
    return left === undefined ? undefined : Math.max(0, left);
  }

  /** Kaster når kjøringens kostnadstak er brukt opp. */
  checkRunBudget(): void {
    if (this.opts.maxRunCostUsd === undefined || this.runCostUsd() < this.opts.maxRunCostUsd) {
      return;
    }
    throw new RunBudgetExceededError(
      `Kostnadstaket for kjøringen (${this.opts.maxRunCostUsd.toFixed(4)} USD igjen da oppgave "${this.opts.taskId}" startet) er brukt opp: ${this.runCostUsd().toFixed(4)} USD.`
    );
  }

  /** Kaster når oppgaven er kansellert, eller fristen eller samlet kjøretid er nådd. */
  checkStopped(): void {
    if (this.reason === null && this.safeIsCancelled()) this.stop('cancelled');
    if (this.reason === null && this.remainingMs() <= 0) this.stop(this.deadlineReason);
    if (this.reason !== null) throw this.stopError();
  }

  /**
   * Som checkStopped, og kaster i tillegg når budsjettet er brukt opp. Kalles før hvert
   * modellkall: steg uten modellkall (verifisering, push) stoppes ikke av budsjettet.
   */
  check(): void {
    this.checkStopped();
    // Oppgavens eget budsjett først: er det brukt opp, er oppgaven endelig.
    if (this.opts.maxCostUsd !== undefined && this.opts.usage.costUsd >= this.opts.maxCostUsd) {
      throw new BudgetExceededError(
        `Budsjettet for oppgave "${this.opts.taskId}" (${this.opts.maxCostUsd} USD) er brukt opp: ${this.opts.usage.costUsd.toFixed(4)} USD.`
      );
    }
    this.checkRunBudget();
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

  /**
   * Som guard(), men når oppgaven stoppes, får kallet `stopGraceMs` på å avslutte, så bruken
   * det rapporterer, kan registreres. null: kallet svarte ikke i tide. Kalleren må selv kaste
   * stoppårsaken (checkStopped) etterpå.
   */
  async settle<T>(promise: Promise<T>): Promise<T | null> {
    try {
      return await this.guard(promise);
    } catch (err) {
      if (!this.controller.signal.aborted) throw err;
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<null>((r) => {
        timer = setTimeout(() => r(null), this.opts.stopGraceMs ?? DEFAULT_STOP_GRACE_MS);
      });
      try {
        return await Promise.race([promise, late]);
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    }
  }

  recordUsage(res: ProviderResponse): void {
    const u = this.opts.usage;
    u.calls += 1;
    u.costUsd += res.costUsd ?? 0;
    // En beregnet kostnad for et stoppet kall dekker bare tokens det rakk å rapportere.
    const incomplete = res.costEstimated && (res.aborted || res.timedOut);
    if (res.costUsd === null || incomplete) u.unpricedCalls += 1;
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
 * Det gjelder også et kall som stoppes underveis; deretter kastes stoppårsaken.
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

  const startedAt = Date.now();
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
  const settled = ctx.run ? await ctx.run.settle(call) : await call;
  const stopped = ctx.run?.signal.aborted === true;
  const res =
    settled ??
    emptyResponse(name, {
      aborted: true,
      durationMs: Date.now() - startedAt,
      errorTail: 'Kallet ble stoppet før det svarte.',
    });

  ctx.run?.recordUsage(res);
  // P1-4: CLI-versjonen der kallet kjørte (probet én gang per runner). Gemini har ingen CLI.
  // Etter et stopp startes ingen ny probe: da er versjonen null.
  const cliVersion =
    !stopped && name !== 'gemini' && ctx.runner?.agentVersion !== undefined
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
    costEstimated: res.costEstimated,
    // Høyeste kostnad Claude fikk for kallet. Når kostnaden er ukjent, er dette det nærmeste
    // vi kommer en øvre grense.
    maxBudgetUsd: maxBudgetUsd ?? null,
    inputTokens: res.inputTokens,
    cachedInputTokens: res.cachedInputTokens,
    outputTokens: res.outputTokens,
    durationMs: res.durationMs,
    timedOut: res.timedOut,
    aborted: res.aborted,
    ...(ctx.run !== undefined ? { totalCostUsd: Number(ctx.run.usage.costUsd.toFixed(6)) } : {}),
  });
  // Avbrutt av signalet: kast årsaken (kansellering eller frist), ikke en leverandørfeil.
  if (stopped || res.aborted) ctx.run?.checkStopped();
  // Stoppet Claude ved kjøringens kostnadstak, er det ikke et mislykket forsøk på oppgaven.
  if (!res.ok) ctx.run?.checkRunBudget();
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
