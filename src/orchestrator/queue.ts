import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ContractParseError, loadTaskContract } from './contractIo.js';
import {
  isResumable,
  openAuditLog,
  resumeTask,
  runTask,
  type RunTaskDeps,
  type RunTaskOptions,
} from './pipeline.js';
import { SandboxUnavailableError } from '../sandbox/runner.js';
import type { OrchestratorConfig } from '../config.js';
import type { TaskStore } from './taskStore.js';
import type { TaskContract, TaskFailure, TaskPhase, TaskState, TaskUsage } from '../types.js';

/** Køen kan ikke starte: ugyldige kontrakter, like id-er eller endrede kontrakter. */
export class QueueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QueueError';
  }
}

/** Underkatalog av auditkatalogen for køenes egne logger, så de aldri deler fil med en oppgave. */
export const QUEUE_NAMESPACE = 'queue';

/**
 * - `pr_created`: oppgaven fikk PR i denne køen.
 * - `already_done`: PR-en fantes fra før. Ingenting ble kjørt.
 * - `needs_publish`: arbeidet er verifisert, men PR-en ble ikke opprettet. Bruk `publish`.
 * - `failed`, `cancelled`: se `failure`.
 * - `error`: oppgaven kom ikke i gang (basegren, lås, sandbox). Se `error`.
 * - `not_started`: køen stoppet før oppgaven.
 */
export type QueueOutcome =
  | 'pr_created'
  | 'already_done'
  | 'needs_publish'
  | 'failed'
  | 'cancelled'
  | 'error'
  | 'not_started';

/** Hvorfor køen stoppet før alle oppgavene var prøvd. */
export type QueueStopReason = 'budget' | 'failure' | 'sandbox' | 'aborted';

export interface QueueTaskResult {
  id: string;
  file: string;
  outcome: QueueOutcome;
  /** Oppgaven fortsatte fra lagret status i stedet for å starte på nytt. */
  resumed: boolean;
  phase: TaskPhase | null;
  prUrl: string | null;
  failure: TaskFailure | null;
  /** Fortsetter oppgaven når samme kø kjøres igjen? */
  resumable: boolean;
  error: string | null;
  /** Bruken i denne køen, ikke oppgavens samlede bruk. */
  costUsd: number;
  calls: number;
  unpricedCalls: number;
}

export interface QueueReport {
  queueId: string;
  startedAt: string;
  finishedAt: string;
  /** Alle oppgavene har en PR. */
  ok: boolean;
  stopReason: QueueStopReason | null;
  maxCostUsd: number | null;
  costUsd: number;
  calls: number;
  /** Kall uten kjent kostnad. Er tallet over 0, kan køen ha kostet mer enn `costUsd`. */
  unpricedCalls: number;
  warnings: string[];
  tasks: QueueTaskResult[];
}

export interface QueueItem {
  file: string;
  contract: TaskContract;
}

export interface QueueOptions extends Pick<
  RunTaskOptions,
  'allowUnprotectedBase' | 'unsafeHost' | 'cancelPollMs'
> {
  /** Felles kostnadstak i USD for alt køen kjører. Kommer i tillegg til hver oppgaves budsjett. */
  maxCostUsd?: number;
  /** Stopp køen når en oppgave ikke får PR. Standard er å gå videre til neste. */
  stopOnFailure?: boolean;
  /** Når signalet avbrytes, startes ingen flere oppgaver. Den som kjører, fullføres. */
  signal?: AbortSignal;
  /** Én linje per hendelse, for terminalen. */
  onProgress?: (line: string) => void;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Leser og kontrollerer alle kontraktene før noe kjøres, så en feil i den siste filen ikke
 * oppdages etter at de første har kostet penger. Kaster QueueError med alle feilene samlet.
 */
export function loadQueue(files: readonly string[], store: TaskStore): QueueItem[] {
  if (files.length === 0) throw new QueueError('Køen er tom: oppgi minst én oppgavefil.');
  const problems: string[] = [];
  const items: QueueItem[] = [];
  const fileOf = new Map<string, string>();
  for (const file of files) {
    let contract: TaskContract;
    try {
      contract = loadTaskContract(file);
    } catch (err) {
      if (!(err instanceof ContractParseError)) throw err;
      problems.push(err.message);
      continue;
    }
    const earlier = fileOf.get(contract.id);
    if (earlier !== undefined) {
      problems.push(`Oppgave-id "${contract.id}" står i både "${earlier}" og "${file}".`);
      continue;
    }
    fileOf.set(contract.id, file);
    if (store.exists(contract.id)) {
      const stored = store.load(contract.id);
      // En oppgave som fortsetter, bruker den lagrede kontrakten. Er filen endret, ville
      // endringen stille blitt ignorert.
      if (isResumable(stored) && !isDeepStrictEqual(stored.contract, contract)) {
        problems.push(
          `Kontrakten "${file}" er endret siden oppgave "${contract.id}" ble startet. Gi den en ny id, eller fortsett den lagrede oppgaven med "resume".`
        );
        continue;
      }
    }
    items.push({ file, contract });
  }
  if (problems.length > 0) {
    throw new QueueError(`Køen startet ikke:\n${problems.map((p) => `- ${p}`).join('\n')}`);
  }
  return items;
}

/** Det kostnadstaket ikke dekker. Vises før første modellkall og i rapporten. */
export function costWarnings(
  config: OrchestratorConfig,
  items: readonly QueueItem[],
  maxCostUsd: number | undefined
): string[] {
  const out: string[] = [];
  const unlimited = items.filter((i) => i.contract.constraints.maxCostUsd === undefined);
  if (maxCostUsd === undefined && unlimited.length > 0) {
    out.push(
      `Ingen kostnadsgrense for ${unlimited.map((i) => i.contract.id).join(', ')}: sett --max-cost-usd (MCP: maxCostUsd) eller constraints.maxCostUsd.`
    );
  }
  if (maxCostUsd === undefined && unlimited.length === items.length) return out;
  const uses = (name: 'codex' | 'gemini'): boolean =>
    items.some(({ contract: { constraints: c } }) =>
      [...c.allowedImplementers, ...c.reviewers, ...c.secondaryReviewers].some((p) => p === name)
    );
  if (config.codexPrice === undefined && uses('codex')) {
    out.push(
      'Kostnadsgrensen dekker ikke Codex-kall: sett AGENT_CODEX_PRICE_USD_PER_MTOK for å regne dem med.'
    );
  }
  if (config.geminiPrice === undefined && config.geminiApiKey !== undefined && uses('gemini')) {
    out.push(
      'Kostnadsgrensen dekker ikke Gemini-kall: sett AGENT_GEMINI_PRICE_USD_PER_MTOK for å regne dem med.'
    );
  }
  return out;
}

function newQueueId(now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').toLowerCase();
  return `queue-${stamp}-${randomBytes(3).toString('hex')}`;
}

type UsageTotals = Pick<TaskUsage, 'costUsd' | 'calls' | 'unpricedCalls'>;

function usageOf(state: TaskState | null): UsageTotals {
  const u = state?.usage;
  return { costUsd: u?.costUsd ?? 0, calls: u?.calls ?? 0, unpricedCalls: u?.unpricedCalls ?? 0 };
}

function outcomeOf(state: TaskState): QueueOutcome {
  switch (state.phase) {
    case 'pr_created':
      return 'pr_created';
    case 'completed':
      return 'needs_publish';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'failed';
  }
}

function describe(result: QueueTaskResult): string {
  const cost = result.calls > 0 ? ` (${result.costUsd.toFixed(4)} USD)` : '';
  switch (result.outcome) {
    case 'pr_created':
      return `PR opprettet: ${result.prUrl ?? 'ukjent'}${cost}`;
    case 'already_done':
      return `har allerede en PR: ${result.prUrl ?? 'ukjent'}`;
    case 'needs_publish':
      return `verifisert, men PR mangler. Kjør "publish --task-id ${result.id}"${cost}`;
    case 'cancelled':
      return `kansellert${cost}`;
    case 'error':
      return `kom ikke i gang: ${result.error ?? 'ukjent feil'}`;
    case 'not_started':
      return 'ikke startet';
    case 'failed':
      return `feilet (${result.failure?.kind ?? 'ukjent'}): ${(result.failure?.reason ?? 'ukjent årsak').split('\n')[0]}${cost}`;
  }
}

/**
 * Kjører flere oppgaver etter hverandre, i rekkefølgen de er oppgitt. Hver oppgave går gjennom
 * den samme `runTask` som ellers: egen sandbox, egne vakter, egen auditlogg og egen PR.
 * Køen legger bare til et felles kostnadstak og fletter aldri noe.
 *
 * - Oppgavene kjører én om gangen. Da er kostnaden for den forrige kjent når den neste
 *   starter, og ingen oppgave endrer repoet mens en annen kontrollerer git-konfigurasjonen.
 * - En oppgave som feiler, stopper ikke de andre, med mindre `stopOnFailure` er satt. Når taket
 *   er nådd eller sandboxen ikke kan startes, startes ingen flere.
 * - Samme kø kan kjøres igjen: oppgaver med PR hoppes over, og avbrutte fortsetter fra lagret
 *   steg. En oppgave som har feilet endelig eller er kansellert, kjøres ikke på nytt.
 */
export async function runQueue(
  deps: RunTaskDeps,
  items: readonly QueueItem[],
  opts: QueueOptions = {}
): Promise<QueueReport> {
  const { config, store } = deps;
  const { maxCostUsd } = opts;
  if (maxCostUsd !== undefined && !(Number.isFinite(maxCostUsd) && maxCostUsd > 0)) {
    throw new QueueError(`Kostnadstaket må være et tall over 0 (fikk ${maxCostUsd}).`);
  }
  const progress = opts.onProgress ?? (() => undefined);
  const started = new Date();
  const queueId = newQueueId(started);
  const warnings = costWarnings(config, items, maxCostUsd);
  const audit = openAuditLog(config, resolve(config.auditDir, QUEUE_NAMESPACE), queueId);
  const total = { costUsd: 0, calls: 0, unpricedCalls: 0 };
  const tasks: QueueTaskResult[] = [];
  let stopReason: QueueStopReason | null = null;

  try {
    audit.record('queue_started', queueId, {
      tasks: items.map((i) => i.contract.id),
      maxCostUsd: maxCostUsd ?? null,
      stopOnFailure: opts.stopOnFailure === true,
      warnings,
    });
    for (const w of warnings) progress(`Advarsel: ${w}`);

    for (const [index, item] of items.entries()) {
      const { id } = item.contract;
      const label = `[${index + 1}/${items.length}] ${id}`;
      const result: QueueTaskResult = {
        id,
        file: item.file,
        outcome: 'not_started',
        resumed: false,
        phase: null,
        prUrl: null,
        failure: null,
        resumable: false,
        error: null,
        costUsd: 0,
        calls: 0,
        unpricedCalls: 0,
      };
      tasks.push(result);
      const read = (): TaskState | null => (store.exists(id) ? store.load(id) : null);
      const apply = (state: TaskState): void => {
        result.outcome = outcomeOf(state);
        result.phase = state.phase;
        result.prUrl = state.prUrl;
        result.failure = state.failure ?? null;
        result.resumable = isResumable(state);
      };

      let ran = false;
      try {
        const before = read();
        if (before !== null && !isResumable(before)) {
          apply(before);
          if (result.outcome === 'pr_created') result.outcome = 'already_done';
          if (!isDeepStrictEqual(before.contract, item.contract)) {
            const note = `Kontrakten "${item.file}" er ulik den oppgave "${id}" ble kjørt med. Gi den en ny id for å kjøre den.`;
            warnings.push(note);
            progress(`Advarsel: ${note}`);
          }
        } else {
          if (opts.signal?.aborted === true) stopReason ??= 'aborted';
          if (maxCostUsd !== undefined && total.costUsd >= maxCostUsd) stopReason ??= 'budget';
          if (stopReason === null) {
            ran = true;
            result.resumed = before !== null;
            progress(`${label}: ${result.resumed ? 'fortsetter' : 'starter'}`);
            const runOpts: RunTaskOptions = {
              queueId,
              allowUnprotectedBase: opts.allowUnprotectedBase === true,
              unsafeHost: opts.unsafeHost === true,
              ...(opts.cancelPollMs !== undefined ? { cancelPollMs: opts.cancelPollMs } : {}),
              ...(maxCostUsd !== undefined ? { maxRunCostUsd: maxCostUsd - total.costUsd } : {}),
            };
            // resumeTask nullstiller bruk aldri: forskjellen er det denne køen brukte.
            const prior = usageOf(before);
            try {
              apply(
                before !== null
                  ? await resumeTask(deps, id, runOpts)
                  : await runTask(deps, item.contract, runOpts)
              );
            } finally {
              const after = usageOf(read());
              result.costUsd = after.costUsd - prior.costUsd;
              result.calls = after.calls - prior.calls;
              result.unpricedCalls = after.unpricedCalls - prior.unpricedCalls;
              total.costUsd += result.costUsd;
              total.calls += result.calls;
              total.unpricedCalls += result.unpricedCalls;
            }
          } else if (before !== null) {
            result.phase = before.phase;
            result.resumable = true;
          }
        }
      } catch (err) {
        // Basegren, lås, sandbox eller ødelagt status: gjelder denne oppgaven. De andre kan
        // fortsatt lykkes, unntatt når sandboxen mangler.
        result.outcome = 'error';
        result.error = message(err).slice(0, 4000);
        if (err instanceof SandboxUnavailableError) stopReason ??= 'sandbox';
      }

      if (result.failure?.kind === 'run_budget_exceeded' && ran) stopReason ??= 'budget';
      if (opts.stopOnFailure === true && ran && result.outcome !== 'pr_created') {
        stopReason ??= 'failure';
      }
      audit.record('queue_task_finished', queueId, {
        task: id,
        outcome: result.outcome,
        resumed: result.resumed,
        failureKind: result.failure?.kind ?? null,
        error: result.error,
        prUrl: result.prUrl,
        costUsd: Number(result.costUsd.toFixed(6)),
        unpricedCalls: result.unpricedCalls,
      });
      progress(`${label}: ${describe(result)}`);
    }

    const report: QueueReport = {
      queueId,
      startedAt: started.toISOString(),
      finishedAt: new Date().toISOString(),
      ok: tasks.every((t) => t.outcome === 'pr_created' || t.outcome === 'already_done'),
      stopReason,
      maxCostUsd: maxCostUsd ?? null,
      costUsd: Number(total.costUsd.toFixed(6)),
      calls: total.calls,
      unpricedCalls: total.unpricedCalls,
      warnings,
      tasks,
    };
    audit.record('queue_finished', queueId, {
      ok: report.ok,
      stopReason,
      costUsd: report.costUsd,
      calls: report.calls,
      unpricedCalls: report.unpricedCalls,
    });
    return report;
  } finally {
    await audit.close();
  }
}
