import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { AuditLog } from '../audit.js';
import { endpointLabel, OtlpAuditSink } from '../telemetry/otlp.js';
import { createQuarantineBundle, QuarantineError } from '../security/quarantine.js';
import { planTask } from './planner.js';
import { validatePlan } from './validator.js';
import {
  attachWorktree,
  BranchMovedError,
  createWorktree,
  deleteLocalBranch,
  removeWorktree,
  worktreeHead,
  WorktreeError,
  type WorktreeHandle,
} from './worktree.js';
import { implementTask } from './implementer.js';
import { assertTaskReady } from './readiness.js';
import { commitImplementation } from './commit.js';
import { reviewCode, reviewHasBlockers } from './reviewer.js';
import { needsSecondaryReview, secondaryReviewCode } from './secondaryReviewer.js';
import { runVerify } from './verifier.js';
import { createTaskPullRequest } from './pr.js';
import { assertBranchFreeOfSecrets, SecretsDetectedError } from './secretGate.js';
import { TaskStore, TaskStoreError } from './taskStore.js';
import {
  BudgetExceededError,
  DeadlineExceededError,
  emptyUsage,
  RunBudgetExceededError,
  TaskCancelledError,
  TaskRun,
  type CallContext,
} from './modelCall.js';
import { ProviderCallError, ProviderUnavailableError } from '../providers/provider.js';
import {
  assertDiffWithinScope,
  ScopeInspectionError,
  ScopeViolationError,
  type ScopeCheckResult,
} from '../security/scope.js';
import {
  assertGitConfigUnchanged,
  gitConfigDigest,
  GitIntegrityError,
} from '../security/gitIntegrity.js';
import {
  assertBaseBranchProtected,
  checkBaseBranchProtection,
} from '../security/baseProtection.js';
import { openRunner, type Runner } from '../sandbox/runner.js';
import type { OrchestratorConfig } from '../config.js';
import type {
  FailureKind,
  ReviewResult,
  TaskAttempt,
  TaskContract,
  TaskPhase,
  TaskState,
  TaskPlan,
  VerifyResult,
} from '../types.js';

export { TaskCancelledError } from './modelCall.js';

/** En ny kjøring ble startet for en id som allerede har lagret status. Bruk resume. */
export class TaskAlreadyExistsError extends TaskStoreError {}

/**
 * Hva som skjer med agentgrenen når en vakt stopper forsøket:
 * - `branch`: grenen beholdes lokalt i karantene (mulig hemmelighet: den kopieres ikke).
 * - `bundle`: commitene lagres som git bundle i karantenekatalogen, deretter slettes grenen
 *   (scope-brudd, S14). Feiler bundelen, beholdes grenen.
 * - `none`: grenen slettes (for eksempel når ingen uavhengig gjennomgang fantes).
 */
type AbortEvidence = 'branch' | 'bundle' | 'none';

/**
 * En vakt stoppet oppgaven: scope-brudd, mulig hemmelighet i agentgrenen, en flyttet gren
 * eller ingen uavhengig gjennomgang. Ikke et vanlig mislykket forsøk: nye forsøk hjelper
 * ikke, og ingenting pushes. `evidence` avgjør hva som skjer med agentgrenen.
 */
class TaskAbortError extends Error {
  constructor(
    message: string,
    readonly evidence: AbortEvidence = 'none'
  ) {
    super(message);
    this.name = 'TaskAbortError';
  }
}

/**
 * Åpner auditloggen for én kjøring, med OTLP-eksport når den er konfigurert. Kalleren må
 * kalle `close()` når kjøringen er ferdig.
 */
export function openAuditLog(config: OrchestratorConfig, dir: string, taskId: string): AuditLog {
  const otlp = config.otlp;
  if (otlp === undefined) return new AuditLog(dir, taskId);
  const sink = new OtlpAuditSink(otlp, taskId);
  const audit = new AuditLog(dir, taskId, { sinks: [sink] });
  audit.record('telemetry_export', taskId, {
    logs: endpointLabel(otlp.logsUrl),
    traces: endpointLabel(otlp.tracesUrl),
    traceId: sink.traceId,
    serviceName: otlp.serviceName,
  });
  return audit;
}

type GuardError = ScopeViolationError | ScopeInspectionError | GitIntegrityError;

function isScopeError(err: unknown): err is GuardError {
  return (
    err instanceof ScopeViolationError ||
    err instanceof ScopeInspectionError ||
    err instanceof GitIntegrityError
  );
}

function scopeAuditData(err: GuardError): Record<string, unknown> {
  return {
    error: err.name,
    reason: err.message,
    violations:
      err instanceof ScopeViolationError
        ? err.violations.map((v) => ({ path: v.path, rule: v.rule }))
        : [],
  };
}

export interface RunTaskOptions {
  /** Kjør alt fram til (men ikke inkludert) faktisk implementering — verifiserer at
   * planlegging, validering og worktree-oppsett fungerer, uten å bruke en implementerings-agent
   * eller opprette PR. Brukes av CLI-kommandoen "dry-run". Status og audit havner i egne
   * navnerom (`<stateDir>/dry-run`, `<auditDir>/dry-run`), så en dry-run aldri overskriver
   * status for en ekte kjøring. Planlegging og validering kjører i runneren som ellers. */
  dryRun?: boolean;
  /** Kjør selv om basegrenen ikke oppfyller kravene til grenbeskyttelse. Auditeres. */
  allowUnprotectedBase?: boolean;
  /**
   * Kjør alle agentroller og verifisering direkte på verten, uten Docker-sandbox. Agenten kan
   * da lese alt brukeren kan lese (HOME, ~/.config/gh, SSH-nøkler) og nå hele nettet.
   * Auditeres som `sandbox_disabled`. Uten denne feiler kjøringen lukket med
   * SandboxUnavailableError når sandboxen ikke kan startes.
   */
  unsafeHost?: boolean;
  /**
   * Høyeste modellkostnad for denne kjøringen i USD. Brukes av oppgavekøen til det felles
   * taket. Kommer i tillegg til `constraints.maxCostUsd` og lagres ikke: når taket er nådd,
   * stopper oppgaven som `run_budget_exceeded` og kan gjenopptas.
   */
  maxRunCostUsd?: number;
  /** Køen oppgaven kjøres fra. Auditeres. */
  queueId?: string;
  /** Hvor ofte kanselleringsflagget leses fra disk mens et steg kjører (ms). Standard 500. */
  cancelPollMs?: number;
}

/** Navnerom for dry-run-status og -audit. */
export const DRY_RUN_NAMESPACE = 'dry-run';

/** Feiltyper der oppgaven kan gjenopptas med `resume` fra lagret steg. */
export const RESUMABLE_FAILURES: ReadonlySet<FailureKind> = new Set<FailureKind>([
  'provider_unavailable',
  'provider_error',
  'infra',
  'deadline_exceeded',
  'run_budget_exceeded',
]);

/** Feiltyper der forsøket teller mot `maxRetries`. Andre teller ikke. */
const COUNTED_FAILURES: ReadonlySet<FailureKind> = new Set<FailureKind>([
  'impl_failed',
  'review_rejected',
  'verify_failed',
]);

function nowIso(): string {
  return new Date().toISOString();
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Antall nye forsøk på et steg (planlegging, validering, gjennomgang, sekundær kontroll)
 * når kallet feiler eller svaret ikke følger skjemaet. AGENT_STEP_RETRIES, 0–5, standard 1.
 */
export function stepRetries(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.AGENT_STEP_RETRIES?.trim();
  if (raw === undefined || raw === '') return 1;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 5) {
    throw new Error(`AGENT_STEP_RETRIES må være et heltall 0–5 (fikk "${raw}").`);
  }
  return n;
}

/** Feil som aldri prøves på nytt i samme steg: stopp, vakter og manglende leverandør. */
function isFinalError(err: unknown): boolean {
  return (
    err instanceof TaskCancelledError ||
    err instanceof DeadlineExceededError ||
    err instanceof BudgetExceededError ||
    err instanceof RunBudgetExceededError ||
    err instanceof ProviderUnavailableError ||
    err instanceof TaskAbortError ||
    err instanceof SecretsDetectedError ||
    isScopeError(err)
  );
}

/**
 * Kjører et steg og prøver det på nytt (høyst stepRetries() ganger) når leverandøren
 * feiler, svaret har feil form eller steget krasjer. Et nytt forsøk på steget bruker ikke
 * opp et implementeringsforsøk (A3).
 */
async function retryStep<T>(ctx: CallContext, step: string, fn: () => Promise<T>): Promise<T> {
  const retries = stepRetries();
  for (let i = 0; ; i++) {
    ctx.run?.check();
    try {
      return await fn();
    } catch (err) {
      if (isFinalError(err) || i >= retries) throw err;
      ctx.audit?.record('step_retry', ctx.taskId, {
        step,
        retry: i + 1,
        error: err instanceof Error ? err.name : 'Error',
        reason: message(err).slice(0, 1000),
      });
    }
  }
}

/** Feiltypen for en feil som stoppet oppgaven. */
export function classifyFailure(err: unknown): FailureKind {
  if (err instanceof TaskCancelledError) return 'cancelled';
  if (err instanceof DeadlineExceededError) return 'deadline_exceeded';
  if (err instanceof BudgetExceededError) return 'budget_exceeded';
  if (err instanceof RunBudgetExceededError) return 'run_budget_exceeded';
  if (err instanceof ProviderUnavailableError) return 'provider_unavailable';
  if (err instanceof ProviderCallError) return 'provider_error';
  if (err instanceof TaskAbortError || err instanceof SecretsDetectedError || isScopeError(err)) {
    return 'policy_violation';
  }
  return 'infra';
}

function newAttempt(
  attempt: number,
  plan: TaskPlan,
  planValidation: { approved: boolean; reasons: string[] }
): TaskAttempt {
  return {
    attempt,
    startedAt: nowIso(),
    finishedAt: null,
    worktreePath: null,
    branchName: null,
    plan,
    planValidation,
    review: null,
    secondaryReview: null,
    verify: null,
    failureReason: null,
    failureKind: null,
  };
}

function formatFindings(label: string, review: ReviewResult): string {
  const blockers = review.findings.filter(
    (f) => f.severity === 'blocker' || f.severity === 'major'
  );
  return `${label}: ${blockers.map((f) => `[${f.severity}] ${f.file ?? ''} ${f.summary}`).join(' | ') || 'ingen detaljer'}`;
}

function buildFailureReason(
  review: ReviewResult | null,
  secondaryReview: ReviewResult | null,
  verify: VerifyResult | null
): string {
  const parts: string[] = [];
  if (review && (!review.approved || reviewHasBlockers(review))) {
    parts.push(formatFindings('Kodegjennomgang avvist', review));
  }
  if (secondaryReview && (!secondaryReview.approved || reviewHasBlockers(secondaryReview))) {
    parts.push(formatFindings('Sekundær kontroll avvist', secondaryReview));
  }
  if (verify && !verify.passed) {
    const failed = verify.commands.filter((c) => !c.passed);
    parts.push(
      `Verifisering feilet: ${failed.map((c) => `"${c.command}" (exit ${c.exitCode})`).join(', ')}`
    );
  }
  return parts.join('\n') || 'Ukjent feil.';
}

/** Forsøk som er ferdige og teller mot `maxRetries` (også eldre forsøk uten feiltype). */
function countedAttempts(state: TaskState): number {
  return state.attempts.filter(
    (a) =>
      a.finishedAt !== null &&
      !attemptSucceeded(a) &&
      (a.failureKind == null || COUNTED_FAILURES.has(a.failureKind))
  ).length;
}

/** Forsøket besto verifiseringen og ble avsluttet uten feil. */
function attemptSucceeded(a: TaskAttempt): boolean {
  return (
    a.finishedAt !== null &&
    a.failureReason === null &&
    a.failureKind == null &&
    a.verify?.passed === true &&
    a.review !== null
  );
}

/**
 * Slår sammen en eventuell kanselleringsflagg satt av en ANNEN prosess (f.eks.
 * CLI-kommandoen "cancel" som skriver rett til disk) inn i det pågående
 * kjøringens minne-state, FØR vi lagrer. Uten dette ville en vanlig
 * store.save(state) her — som alltid skriver hele det in-memory state-objektet
 * — kunne overskrive og dermed miste en kansellering satt utenfra mellom to
 * lagringer.
 */
function syncCancelledFromDisk(store: TaskStore, state: TaskState): void {
  if (!store.exists(state.contract.id)) return;
  const onDisk = store.load(state.contract.id);
  if (onDisk.cancelled) {
    state.cancelled = true;
  }
}

/** Lagrer status, men mister aldri en kansellering satt utenfra (se syncCancelledFromDisk). */
function persist(store: TaskStore, state: TaskState): void {
  syncCancelledFromDisk(store, state);
  store.save(state);
}

export interface RunTaskDeps {
  config: OrchestratorConfig;
  store: TaskStore;
}

/** Status, lagring og audit for én kjøring av én oppgave. */
class Session {
  /** Kjøringen som pågår. Kjøretiden følger med i hver lagring, så den overlever en krasj. */
  run: TaskRun | null = null;

  constructor(
    readonly config: OrchestratorConfig,
    readonly store: TaskStore,
    readonly audit: AuditLog,
    readonly state: TaskState
  ) {}

  get id(): string {
    return this.state.contract.id;
  }

  persist(): void {
    if (this.run !== null) this.state.activeMs = Math.round(this.run.activeMs());
    persist(this.store, this.state);
  }

  setPhase(phase: TaskPhase): void {
    this.state.phase = phase;
    this.state.updatedAt = nowIso();
    this.persist();
    this.audit.record('phase_changed', this.id, { phase });
  }

  /** Stopper oppgaven med en feiltype. `cancelled` gir fasen `cancelled`, alt annet `failed`. */
  fail(kind: FailureKind, reason: string): TaskState {
    const short = reason.slice(0, 4000);
    this.state.failure = { kind, reason: short, at: nowIso() };
    if (kind === 'cancelled') this.state.cancelled = true;
    this.setPhase(kind === 'cancelled' ? 'cancelled' : 'failed');
    this.audit.record(kind === 'cancelled' ? 'task_cancelled' : 'task_failed', this.id, {
      kind,
      reason: short,
      resumable: RESUMABLE_FAILURES.has(kind),
      usage: this.state.usage,
    });
    return this.state;
  }
}

function openTaskRun(session: Session, opts: RunTaskOptions): TaskRun {
  const { cancelPollMs, maxRunCostUsd } = opts;
  const { state, store } = session;
  state.usage = state.usage ?? emptyUsage();
  const contract = state.contract;
  const run = new TaskRun({
    taskId: contract.id,
    timeoutMinutes: contract.constraints.timeoutMinutes,
    ...(contract.constraints.maxTotalMinutes !== undefined
      ? { maxTotalMinutes: contract.constraints.maxTotalMinutes }
      : {}),
    priorActiveMs: state.activeMs ?? 0,
    ...(contract.constraints.maxCostUsd !== undefined
      ? { maxCostUsd: contract.constraints.maxCostUsd }
      : {}),
    ...(maxRunCostUsd !== undefined ? { maxRunCostUsd } : {}),
    usage: state.usage,
    isCancelled: () => store.exists(contract.id) && store.load(contract.id).cancelled,
    onUsage: () => session.persist(),
    ...(cancelPollMs !== undefined ? { cancelPollMs } : {}),
  });
  session.run = run;
  return run;
}

/**
 * Kan oppgaven gjenopptas? Ikke-terminale faser kan alltid. En feilet oppgave kan når
 * feiltypen er gjenopptakbar (leverandør, infrastruktur, tidsfrist).
 */
export function isResumable(state: TaskState): boolean {
  if (!isTerminalPhase(state.phase)) return true;
  return (
    state.phase === 'failed' &&
    !state.dryRun &&
    state.failure != null &&
    RESUMABLE_FAILURES.has(state.failure.kind)
  );
}

/**
 * Kjører hele arbeidsflyten for én oppgavekontrakt: planlegging → validering →
 * (implementering → gjennomgang → sekundær kontroll → verifisering)* med begrenset antall
 * forsøk → PR. Status lagres etter hvert steg (TaskStore), og hendelser logges (AuditLog),
 * så en avbrutt kjøring kan gjenopptas fra lagret steg med `resumeTask`.
 *
 * Før arbeidsflyten starter:
 * - Eksklusiv lås per oppgave-id (også for dry-run). Kaster TaskLockedError.
 * - En ny kjøring for en id med lagret status avvises (TaskAlreadyExistsError).
 * - Ekte kjøringer krever beskyttet basegren (BaseBranchProtectionError), med mindre
 *   `allowUnprotectedBase` er satt.
 * - Alle kjøringer, også dry-run, krever sandboxen (SandboxUnavailableError), med mindre
 *   `unsafeHost` er satt. Runneren lever like lenge som kjøringen og ryddes alltid opp.
 *
 * Under kjøringen gjelder `constraints.timeoutMinutes` som frist for hele kjøringen og
 * `constraints.maxCostUsd` og `constraints.maxTotalMinutes` som budsjett for hele oppgaven, på
 * tvers av `resume`. Kansellering stopper steget som kjører.
 */
export async function runTask(
  deps: RunTaskDeps,
  contract: TaskContract,
  opts: RunTaskOptions = {},
  resumeState?: TaskState
): Promise<TaskState> {
  const dryRun = opts.dryRun ?? false;
  if (dryRun && resumeState) {
    throw new TaskStoreError(
      `Dry-run kan ikke gjenoppta oppgave "${contract.id}". Kjør dry-run med en kontraktfil.`
    );
  }

  const lock = deps.store.acquireLock(contract.id);
  try {
    let startState = resumeState;
    if (resumeState) {
      // Les status på nytt under lås: en annen prosess kan ha fullført oppgaven etter at
      // kalleren leste den.
      const fresh = deps.store.load(contract.id);
      if (!isResumable(fresh)) return fresh;
      fresh.cancelled = false;
      startState = fresh;
    } else if (!dryRun && deps.store.exists(contract.id)) {
      throw new TaskAlreadyExistsError(
        `Oppgave "${contract.id}" har allerede lagret status. Bruk "resume ${contract.id}", ` +
          'eller gi kontrakten en ny id.'
      );
    }

    const store = dryRun ? deps.store.namespace(DRY_RUN_NAMESPACE) : deps.store;
    const audit = openAuditLog(
      deps.config,
      dryRun ? resolve(deps.config.auditDir, DRY_RUN_NAMESPACE) : deps.config.auditDir,
      contract.id
    );

    try {
      if (opts.queueId !== undefined) {
        audit.record('queued_run', contract.id, {
          queueId: opts.queueId,
          maxRunCostUsd: opts.maxRunCostUsd ?? null,
        });
      }
      if (!dryRun) await preflightBaseBranch(deps.config, contract, opts, audit);
      const runner = await openRunner(
        deps.config,
        contract.id,
        { unsafeHost: opts.unsafeHost === true },
        audit
      );

      try {
        const state: TaskState = startState ?? {
          contract,
          phase: 'created',
          createdAt: nowIso(),
          updatedAt: nowIso(),
          attempts: [],
          prUrl: null,
          cancelled: false,
          dryRun,
        };
        const session = new Session(deps.config, store, audit, state);
        return await executeTask(session, runner, dryRun, opts, startState !== undefined);
      } finally {
        await runner.close();
      }
    } finally {
      await audit.close();
    }
  } finally {
    lock.release();
  }
}

async function preflightBaseBranch(
  config: OrchestratorConfig,
  contract: TaskContract,
  opts: Pick<RunTaskOptions, 'allowUnprotectedBase'>,
  audit: AuditLog
): Promise<void> {
  const branch = contract.git.baseBranch;
  if (opts.allowUnprotectedBase) {
    const report = await checkBaseBranchProtection(config, branch);
    audit.record('base_protection_overridden', contract.id, {
      branch,
      repo: report.repo,
      protected: report.ok,
      problems: report.problems,
    });
    return;
  }
  let report;
  try {
    report = await assertBaseBranchProtected(config, branch);
  } catch (err) {
    audit.record('base_protection_failed', contract.id, { branch, reason: message(err) });
    throw err;
  }
  audit.record('base_protection_verified', contract.id, {
    branch,
    repo: report.repo,
    sources: report.sources,
    warnings: report.warnings,
  });
}

type AttemptOutcome =
  | { kind: 'success' }
  | { kind: 'impl_failed' | 'review_rejected' | 'verify_failed'; reason: string };

/** Det en kjøring trenger på tvers av stegene. */
interface Exec {
  session: Session;
  ctx: CallContext & { run: TaskRun; runner: Runner };
  plan: TaskPlan;
  configDigest: string;
}

async function executeTask(
  session: Session,
  runner: Runner,
  dryRun: boolean,
  opts: RunTaskOptions,
  resumed: boolean
): Promise<TaskState> {
  const { config, audit, state } = session;
  const contract = state.contract;
  state.failure = null;
  const run = openTaskRun(session, opts);
  const ctx = { config, runner, audit, taskId: contract.id, run };
  if (resumed) {
    audit.record('task_resumed', contract.id, {
      phase: state.phase,
      attempts: state.attempts.length,
      deadlineAt: new Date(run.deadlineAt).toISOString(),
    });
  }

  try {
    let plan: TaskPlan;
    let planValidation: { approved: boolean; reasons: string[] };
    const legacy = [...state.attempts]
      .reverse()
      .find((a) => a.plan !== null && a.planValidation?.approved === true);
    const stored =
      state.approvedPlan ??
      (legacy?.plan && legacy.planValidation
        ? { plan: legacy.plan, validation: legacy.planValidation }
        : undefined);
    if (stored) {
      plan = stored.plan;
      planValidation = stored.validation;
      audit.record('plan_reused_on_resume', contract.id, {});
    } else {
      if (!dryRun) await assertTaskReady(ctx, contract);
      session.setPhase('planning');
      if (state.draftPlan !== undefined) {
        // Planen er betalt, men kjøringen stoppet før valideringen var ferdig.
        plan = state.draftPlan;
        audit.record('plan_reused_on_resume', contract.id, { validated: false });
      } else {
        plan = await retryStep(ctx, 'plan', () => planTask(ctx, contract));
        audit.record('plan_created', contract.id, {
          summary: plan.summary,
          steps: plan.steps.length,
        });
        state.draftPlan = plan;
        session.persist();
      }

      const candidate = plan;
      planValidation = await retryStep(ctx, 'validate', () =>
        validatePlan(ctx, contract, candidate)
      );
      audit.record('plan_validated', contract.id, {
        approved: planValidation.approved,
        reasons: planValidation.reasons,
      });
      delete state.draftPlan;
      if (!planValidation.approved) {
        return session.fail('plan_rejected', `Plan avvist: ${planValidation.reasons.join('; ')}`);
      }
      state.approvedPlan = { plan, validation: planValidation };
      session.setPhase('plan_validated');
    }

    // Fingeravtrykk av git-konfigurasjonen før noen agent skriver i denne oppgaven. Låses
    // i state, så et resume ikke tar et nytt avtrykk av konfig agenten kan ha endret.
    state.security = state.security ?? {};
    if (state.security.gitConfigDigest === undefined) {
      state.security.gitConfigDigest = await gitConfigDigest(config);
      session.persist();
    }
    const exec: Exec = { session, ctx, plan, configDigest: state.security.gitConfigDigest };
    return await attemptLoop(exec, planValidation, dryRun);
  } catch (err) {
    return session.fail(classifyFailure(err), message(err));
  } finally {
    run.close();
  }
}

async function attemptLoop(
  exec: Exec,
  planValidation: { approved: boolean; reasons: string[] },
  dryRun: boolean
): Promise<TaskState> {
  const { session, ctx, plan, configDigest } = exec;
  const { config, audit, state } = session;
  const contract = state.contract;
  const maxAttempts = contract.constraints.maxRetries + 1;
  // Tilbakemelding til neste forsøk: begrunnelsen fra siste forsøk som teller.
  let feedback: string | undefined =
    [...state.attempts]
      .reverse()
      .find(
        (a) =>
          a.finishedAt !== null &&
          a.failureReason !== null &&
          (a.failureKind == null || COUNTED_FAILURES.has(a.failureKind))
      )?.failureReason ?? undefined;

  for (;;) {
    const last = state.attempts.at(-1);

    // PR-steget ble ikke fullført i en tidligere kjøring. publishAttempt sjekker stopp selv.
    if (last && attemptSucceeded(last)) {
      const worktree = await reopenSucceeded(session, last);
      return publishAttempt(session, ctx.run, last, plan, worktree, configDigest);
    }
    ctx.run.checkStopped();

    let attempt: TaskAttempt;
    let worktree: WorktreeHandle;
    if (last && last.finishedAt === null) {
      const reopened = await reopenAttempt(session, last);
      if (reopened === null) continue;
      attempt = last;
      worktree = reopened;
      audit.record('attempt_resumed', contract.id, {
        attempt: attempt.attempt,
        step: attempt.step,
        worktree: worktree.path,
      });
    } else {
      if (countedAttempts(state) >= maxAttempts) break;
      attempt = newAttempt(state.attempts.length + 1, plan, planValidation);
      state.attempts.push(attempt);
      session.setPhase('implementing');
      audit.record('attempt_started', contract.id, { attempt: attempt.attempt });

      // Agenten i et tidligere forsøk kan ha endret delt git-konfig (remote, fetch-refspec,
      // hooks, filter-drivere). Da kjøres ingen flere git-kall for oppgaven.
      try {
        await assertGitConfigUnchanged(config, configDigest);
      } catch (err) {
        if (!(err instanceof GitIntegrityError)) throw err;
        audit.record('scope_violation', contract.id, {
          attempt: attempt.attempt,
          stage: 'before_worktree',
          ...scopeAuditData(err),
        });
        return finishAndFail(
          session,
          attempt,
          'policy_violation',
          `Git-integritet: ${err.message}`
        );
      }

      try {
        const lockedBase = state.security?.baseSha;
        worktree = await createWorktree(
          config,
          contract.id,
          attempt.attempt,
          contract.git.branchPrefix,
          contract.git.baseBranch,
          lockedBase !== undefined ? { baseSha: lockedBase } : {}
        );
      } catch (err) {
        audit.record('worktree_failed', contract.id, { reason: message(err) });
        return finishAndFail(
          session,
          attempt,
          'infra',
          `Worktree-opprettelse feilet: ${message(err)}`,
          'interrupted'
        );
      }
      if (state.security && state.security.baseSha === undefined && worktree.baseSha) {
        state.security.baseSha = worktree.baseSha;
      }
      attempt.worktreePath = worktree.path;
      attempt.branchName = worktree.branch;
      attempt.step = 'worktree';
      audit.record('worktree_created', contract.id, {
        path: worktree.path,
        branch: worktree.branch,
      });
      session.persist();

      if (dryRun) {
        attempt.finishedAt = nowIso();
        audit.record('dry_run_stub', contract.id, {
          note: 'Stoppet før implementering — kun planlegging/validering/worktree testet.',
        });
        await removeWorktree(config, worktree).catch(() => undefined);
        await deleteLocalBranch(config, worktree.branch).catch(() => undefined);
        session.setPhase('completed');
        return state;
      }
    }

    let outcome: AttemptOutcome;
    try {
      outcome = await runAttemptSteps(exec, attempt, worktree, feedback);
    } catch (err) {
      return stopAttempt(session, attempt, worktree, err);
    }

    if (outcome.kind === 'success') {
      attempt.finishedAt = nowIso();
      session.persist();
      return publishAttempt(session, ctx.run, attempt, plan, worktree, configDigest);
    }

    attempt.failureKind = outcome.kind;
    attempt.failureReason = outcome.reason.slice(0, 4000);
    attempt.finishedAt = nowIso();
    feedback = attempt.failureReason;
    audit.record('attempt_failed', contract.id, {
      attempt: attempt.attempt,
      kind: outcome.kind,
      reason: attempt.failureReason,
    });
    await removeWorktree(config, worktree).catch(() => undefined);
    await deleteLocalBranch(config, worktree.branch).catch(() => undefined);
    if (countedAttempts(state) < maxAttempts) session.setPhase('retry_pending');
    else session.persist();
  }

  const lastCounted = [...state.attempts]
    .reverse()
    .find((a) => a.finishedAt !== null && a.failureKind != null);
  return session.fail(
    lastCounted?.failureKind ?? 'impl_failed',
    lastCounted?.failureReason ?? `Ingen forsøk lyktes innen ${maxAttempts} forsøk.`
  );
}

/** Avslutter forsøket med en feiltype og stopper oppgaven. */
function finishAndFail(
  session: Session,
  attempt: TaskAttempt,
  taskKind: FailureKind,
  reason: string,
  attemptKind: FailureKind = taskKind
): TaskState {
  attempt.failureKind = attemptKind;
  attempt.failureReason = reason.slice(0, 4000);
  attempt.finishedAt = nowIso();
  return session.fail(taskKind, reason);
}

/**
 * S14: lagrer agentgrenens commits som git bundle i karantenekatalogen og sletter deretter
 * grenen. Feiler bundelen, beholdes grenen. Har grenen ingen commits utover basen, finnes
 * ingenting å bevare, og grenen slettes. Returnerer en setning til feilårsaken.
 */
async function quarantineBranch(
  session: Session,
  attempt: TaskAttempt,
  worktree: WorktreeHandle
): Promise<string> {
  const { config, audit } = session;
  const branch = worktree.branch;
  const baseSha = worktree.baseSha ?? session.state.security?.baseSha;
  try {
    if (baseSha === undefined) throw new QuarantineError('Base-commiten er ukjent.');
    const bundle = await createQuarantineBundle(config, {
      taskId: session.id,
      attempt: attempt.attempt,
      branch,
      baseSha,
    });
    audit.record('quarantine_bundle', session.id, {
      attempt: attempt.attempt,
      path: bundle.path,
      sha256: bundle.sha256,
      bytes: bundle.bytes,
      branch: bundle.branch,
      head: bundle.head,
      base: bundle.base,
    });
    await deleteLocalBranch(config, branch).catch(() => undefined);
    return ` Commitene er lagret i karantene: ${bundle.path}.`;
  } catch (err) {
    if (err instanceof QuarantineError && err.empty) {
      audit.record('quarantine_bundle_skipped', session.id, {
        attempt: attempt.attempt,
        branch,
        reason: err.message,
      });
      await deleteLocalBranch(config, branch).catch(() => undefined);
      return '';
    }
    audit.record('quarantine_bundle_failed', session.id, {
      attempt: attempt.attempt,
      branch,
      reason: message(err),
    });
    return ` Bundelen kunne ikke lages; grenen ${branch} er beholdt lokalt i karantene.`;
  }
}

/**
 * Et forsøk ble stoppet av en feil (ikke et vanlig mislykket forsøk).
 *
 * - Vakt (policy_violation): forsøket avsluttes, worktreet fjernes, og grenen slettes eller
 *   beholdes i karantene.
 * - Kansellering og budsjett: forsøket avsluttes, worktree og gren fjernes.
 * - Leverandør, infrastruktur, tidsfrist og køens kostnadstak: oppgaven kan gjenopptas. Har forsøket en
 *   commit, beholdes grenen og forsøket står uavsluttet, så `resume` fortsetter fra lagret
 *   steg. Uten commit avsluttes forsøket som `interrupted` (teller ikke).
 */
async function stopAttempt(
  session: Session,
  attempt: TaskAttempt,
  worktree: WorktreeHandle,
  err: unknown
): Promise<TaskState> {
  const { config } = session;
  const kind = classifyFailure(err);
  const reason = message(err);
  await removeWorktree(config, worktree).catch(() => undefined);

  if (kind === 'policy_violation') {
    const evidence = err instanceof TaskAbortError ? err.evidence : 'none';
    let note = '';
    if (evidence === 'bundle') {
      note = await quarantineBranch(session, attempt, worktree);
    } else if (evidence === 'none') {
      await deleteLocalBranch(config, worktree.branch).catch(() => undefined);
    }
    return finishAndFail(session, attempt, kind, reason + note);
  }
  if (RESUMABLE_FAILURES.has(kind) && attempt.headSha !== undefined) {
    attempt.failureReason = null;
    session.audit.record('attempt_paused', session.id, {
      attempt: attempt.attempt,
      step: attempt.step,
      kind,
      branch: worktree.branch,
    });
    return session.fail(kind, reason);
  }
  await deleteLocalBranch(config, worktree.branch).catch(() => undefined);
  return finishAndFail(
    session,
    attempt,
    kind,
    reason,
    RESUMABLE_FAILURES.has(kind) ? 'interrupted' : kind
  );
}

/**
 * Åpner et uavsluttet forsøk igjen ved resume. Med en commit fra orkestratoren fortsetter
 * forsøket fra lagret steg: worktreet gjenbrukes, eller grenen festes i et nytt (den må
 * stå på commiten). Uten commit ryddes worktree og gren (A5), og forsøket avsluttes som
 * `interrupted`; det teller ikke. Returnerer null i det siste tilfellet.
 */
async function reopenAttempt(
  session: Session,
  attempt: TaskAttempt
): Promise<WorktreeHandle | null> {
  const { config, audit, state } = session;
  const committed =
    attempt.headSha !== undefined &&
    attempt.branchName !== null &&
    attempt.step !== undefined &&
    attempt.step !== 'worktree';

  if (committed) {
    try {
      return await openCommittedWorktree(session, attempt);
    } catch (err) {
      if (err instanceof TaskAbortError) {
        attempt.failureKind = 'policy_violation';
        attempt.failureReason = err.message.slice(0, 4000);
        attempt.finishedAt = nowIso();
        throw err;
      }
      if (!(err instanceof WorktreeError)) throw err;
      // Grenen finnes ikke lenger: forsøket kan ikke fortsette, men har ikke feilet.
      audit.record('attempt_unrecoverable', state.contract.id, {
        attempt: attempt.attempt,
        reason: err.message,
      });
    }
  } else if (attempt.worktreePath !== null) {
    await removeWorktree(config, {
      path: attempt.worktreePath,
      branch: attempt.branchName ?? '',
    }).catch(() => undefined);
  }
  if (attempt.branchName !== null) {
    await deleteLocalBranch(config, attempt.branchName).catch(() => undefined);
  }
  attempt.failureKind = 'interrupted';
  attempt.failureReason =
    attempt.failureReason ?? 'Forsøket ble avbrutt før en commit ble lagret. Teller ikke.';
  attempt.finishedAt = nowIso();
  audit.record('attempt_interrupted', state.contract.id, {
    attempt: attempt.attempt,
    worktree: attempt.worktreePath,
    branch: attempt.branchName,
  });
  session.persist();
  return null;
}

/**
 * Worktreet for et forsøk med commit: det eksisterende, eller grenen festet på nytt.
 * Worktree og gren må stå på commiten orkestratoren laget; ellers stoppes oppgaven
 * (TaskAbortError), siden vaktene og gjennomgangen gjaldt den commiten.
 */
async function openCommittedWorktree(
  session: Session,
  attempt: TaskAttempt
): Promise<WorktreeHandle> {
  const { config, state } = session;
  const headSha = attempt.headSha;
  const branch = attempt.branchName;
  if (headSha === undefined || branch === null) {
    throw new WorktreeError(`Forsøk ${attempt.attempt} mangler commit eller gren.`);
  }
  const path =
    attempt.worktreePath ?? resolve(config.worktreeDir, `${state.contract.id}-${attempt.attempt}`);
  const baseSha = state.security?.baseSha;
  let handle: WorktreeHandle;
  if (existsSync(path)) {
    const head = await worktreeHead(path);
    if (head !== headSha) {
      throw new TaskAbortError(
        `Worktreet ${path} står på ${head ?? 'ukjent commit'}, ikke på commiten orkestratoren laget (${headSha}).`,
        'bundle'
      );
    }
    handle = { path, branch };
  } else {
    try {
      handle = await attachWorktree(config, branch, path, headSha);
    } catch (err) {
      if (err instanceof BranchMovedError) throw new TaskAbortError(err.message, 'bundle');
      throw err;
    }
  }
  if (baseSha !== undefined) handle.baseSha = baseSha;
  attempt.worktreePath = handle.path;
  session.persist();
  return handle;
}

/** Worktreet for et vellykket forsøk som ikke har fått PR (resume eller publish). */
async function reopenSucceeded(session: Session, attempt: TaskAttempt): Promise<WorktreeHandle> {
  if (attempt.headSha === undefined) {
    throw new TaskStoreError(
      `Forsøk ${attempt.attempt} mangler lagret commit (lagret av en eldre versjon). ` +
        'Commiten kan ikke bekreftes, så den publiseres ikke. Kjør oppgaven på nytt med en ny id.'
    );
  }
  return openCommittedWorktree(session, attempt);
}

/**
 * Stegene i ett forsøk. Fortsetter fra `attempt.step`: implementering og commit hoppes over
 * når commiten finnes, gjennomgang når den er bestått. Scope-vakt og hemmelighetsport
 * kjøres alltid, også ved resume.
 */
async function runAttemptSteps(
  exec: Exec,
  attempt: TaskAttempt,
  worktree: WorktreeHandle,
  feedback: string | undefined
): Promise<AttemptOutcome> {
  const { session, ctx, plan, configDigest } = exec;
  const { config, audit, state } = session;
  const contract = state.contract;
  const run = ctx.run;

  if (attempt.step === undefined || attempt.step === 'worktree') {
    session.setPhase('implementing');
    const impl = await implementTask(ctx, contract, plan, worktree.path, feedback);
    attempt.implementer = impl.implementer;
    audit.record('implementation_finished', contract.id, {
      implementer: impl.implementer,
      ok: impl.ok,
      timedOut: impl.timedOut,
    });
    if (!impl.ok) {
      return {
        kind: 'impl_failed',
        reason: `${impl.implementer}: ${impl.stderrTail || impl.summary || 'ukjent feil'}`.slice(
          0,
          2000
        ),
      };
    }
    run.checkStopped();

    // Orkestratoren committer agentens endringer, så scope-vakt, skanning, gjennomgang og
    // push ser nøyaktig samme commit. Git-konfigen sjekkes først: `git add` kjører
    // clean-filtre derfra, og agenten (på verten) kan ha skrevet i den.
    try {
      await assertGitConfigUnchanged(config, configDigest);
      const commit = await commitImplementation(
        config,
        contract,
        worktree,
        attempt.attempt,
        impl.implementer
      );
      audit.record('implementation_committed', contract.id, {
        attempt: attempt.attempt,
        committed: commit.committed,
        head: commit.headSha,
      });
      attempt.headSha = commit.headSha;
    } catch (err) {
      if (!isScopeError(err)) throw err;
      audit.record('scope_violation', contract.id, {
        attempt: attempt.attempt,
        stage: 'after_implementation',
        ...scopeAuditData(err),
      });
      throw new TaskAbortError(`Scope-vakt: ${err.message}`, 'bundle');
    }
    attempt.step = 'committed';
    session.persist();
  }

  const scope = await guardCommit(session, attempt, worktree);

  if (attempt.step === 'committed') {
    const review = await reviewAttempt(exec, attempt, worktree, scope);
    if (review !== null) return { kind: 'review_rejected', reason: review };
    attempt.step = 'reviewed';
    session.persist();
  } else {
    audit.record('review_reused_on_resume', contract.id, { attempt: attempt.attempt });
  }

  if (attempt.step === 'reviewed') {
    run.checkStopped();
    session.setPhase('verifying');
    const verify = await runVerify(config, contract, worktree.path, ctx.runner, run);
    attempt.verify = verify;
    audit.record('verify_finished', contract.id, { passed: verify.passed });
    if (!verify.passed) {
      return { kind: 'verify_failed', reason: buildFailureReason(null, null, verify) };
    }
    attempt.step = 'verified';
    session.persist();
  }
  return { kind: 'success' };
}

/**
 * Scope-vakt og hemmelighetsport på commiten (begge lag: egne mønstre og gitleaks).
 * Commiten må være den orkestratoren laget. Kaster TaskAbortError.
 */
async function guardCommit(
  session: Session,
  attempt: TaskAttempt,
  worktree: WorktreeHandle
): Promise<ScopeCheckResult> {
  const { config, audit, state } = session;
  const contract = state.contract;
  let scope: ScopeCheckResult;
  try {
    scope = await assertDiffWithinScope(config, contract, worktree);
  } catch (err) {
    if (!isScopeError(err)) throw err;
    audit.record('scope_violation', contract.id, {
      attempt: attempt.attempt,
      stage: 'after_implementation',
      ...scopeAuditData(err),
    });
    throw new TaskAbortError(`Scope-vakt: ${err.message}`, 'bundle');
  }
  if (attempt.headSha !== undefined && scope.headSha !== attempt.headSha) {
    throw new TaskAbortError(
      `Agentgrenen ${worktree.branch} står på ${scope.headSha}, ikke på commiten orkestratoren laget (${attempt.headSha}).`,
      'bundle'
    );
  }
  audit.record('scope_check_passed', contract.id, {
    attempt: attempt.attempt,
    files: scope.files.length,
  });

  // Hemmelighetsporten: hver commit (patch, melding, forfatter) skannes før diffen sendes
  // til en gjennomgangsleverandør. Treff stopper oppgaven, og grenen beholdes i karantene.
  try {
    const report = await assertBranchFreeOfSecrets(
      worktree.path,
      scope.baseSha,
      scope.headSha,
      'before_review'
    );
    audit.record('secret_scan_passed', contract.id, {
      attempt: attempt.attempt,
      gitleaks: report?.gitleaks ?? 'ukjent',
    });
  } catch (err) {
    if (err instanceof SecretsDetectedError) {
      audit.record('secret_detected', contract.id, {
        attempt: attempt.attempt,
        stage: err.stage,
        patterns: err.patterns,
        quarantinedBranch: worktree.branch,
      });
      throw new TaskAbortError(
        `${err.message} Grenen ${worktree.branch} er beholdt lokalt i karantene.`,
        'branch'
      );
    }
    if (!isScopeError(err)) throw err;
    audit.record('scope_violation', contract.id, {
      attempt: attempt.attempt,
      stage: 'secret_scan',
      ...scopeAuditData(err),
    });
    throw new TaskAbortError(`Hemmelighetsskanning: ${err.message}`, 'bundle');
  }
  return scope;
}

/**
 * Gjennomgang og eventuell sekundær kontroll av den sjekkede commiten. Returnerer null når
 * begge besto, ellers begrunnelsen. Mangler en uavhengig gjennomgang, stoppes oppgaven.
 */
async function reviewAttempt(
  exec: Exec,
  attempt: TaskAttempt,
  worktree: WorktreeHandle,
  scope: ScopeCheckResult
): Promise<string | null> {
  const { session, ctx, plan } = exec;
  const { audit, state } = session;
  const contract = state.contract;
  const implementer = attempt.implementer;
  if (implementer === undefined) {
    throw new Error(`Forsøk ${attempt.attempt} mangler implementerer; kan ikke gjennomgås.`);
  }

  session.setPhase('reviewing');
  const review = await retryStep(ctx, 'review', () =>
    reviewCode(ctx, contract, plan, worktree.path, scope.baseSha, scope.headSha)
  );
  attempt.review = review;
  attempt.secondaryReview = null;
  session.persist();
  audit.record('review_finished', contract.id, {
    reviewer: review.reviewer,
    approved: review.approved,
    findings: review.findings.length,
  });

  let secondaryReview: ReviewResult | null = null;
  if (needsSecondaryReview(contract, implementer, review)) {
    session.setPhase('secondary_review');
    secondaryReview = await retryStep(ctx, 'secondary_review', () =>
      secondaryReviewCode(ctx, contract, plan, worktree.path, scope.baseSha, scope.headSha)
    );
    attempt.secondaryReview = secondaryReview;
    session.persist();
    if (secondaryReview) {
      audit.record('secondary_review_finished', contract.id, {
        reviewer: secondaryReview.reviewer,
        approved: secondaryReview.approved,
        findings: secondaryReview.findings.length,
      });
    } else {
      audit.record('secondary_review_unavailable', contract.id, {});
    }
  }

  // Minst én gjennomgang må komme fra en annen leverandør enn implementereren. Mangler den,
  // hjelper ikke nye forsøk: oppgaven stoppes før verifisering og PR.
  const independent =
    review.reviewer !== implementer ||
    (secondaryReview !== null && secondaryReview.reviewer !== implementer);
  if (!independent) {
    if (contract.constraints.requireIndependentReview) {
      audit.record('independent_review_missing', contract.id, {
        attempt: attempt.attempt,
        implementer,
        reviewer: review.reviewer,
      });
      throw new TaskAbortError(
        `Ingen uavhengig gjennomgang: implementereren (${implementer}) gjennomgikk sin egen endring, og ingen sekundær leverandør (${contract.constraints.secondaryReviewers.join(', ')}) var tilgjengelig. Kjør "doctor" for detaljer.`
      );
    }
    audit.record('independent_review_waived', contract.id, {
      attempt: attempt.attempt,
      implementer,
      reviewer: review.reviewer,
    });
  }

  const reviewOk = review.approved && !reviewHasBlockers(review);
  const secondaryOk =
    !secondaryReview || (secondaryReview.approved && !reviewHasBlockers(secondaryReview));
  return reviewOk && secondaryOk ? null : buildFailureReason(review, secondaryReview, null);
}

/** Push og PR for et vellykket forsøk. Worktreet fjernes alltid etterpå. */
async function publishAttempt(
  session: Session,
  run: TaskRun | null,
  attempt: TaskAttempt,
  plan: TaskPlan,
  worktree: WorktreeHandle,
  configDigest: string
): Promise<TaskState> {
  const { config, audit, state } = session;
  const contract = state.contract;
  try {
    run?.checkStopped();
    const pr = await createTaskPullRequest(
      config,
      contract,
      attempt.plan ?? plan,
      attempt.review as ReviewResult,
      attempt.secondaryReview,
      attempt.verify as VerifyResult,
      worktree,
      { gitConfigDigest: configDigest }
    );
    state.prUrl = pr.htmlUrl;
    session.setPhase('pr_created');
    audit.record('pr_created', contract.id, { url: pr.htmlUrl, number: pr.number });
  } catch (err) {
    if (err instanceof SecretsDetectedError) {
      // Hemmelighet i commitene eller PR-teksten: ingenting er pushet eller opprettet.
      // Grenen beholdes lokalt i karantene.
      const reason = `${err.message} Grenen ${worktree.branch} er beholdt lokalt i karantene.`;
      audit.record('secret_detected', contract.id, {
        attempt: attempt.attempt,
        stage: err.stage,
        patterns: err.patterns,
        quarantinedBranch: worktree.branch,
      });
      return finishPublishFailure(session, attempt, reason);
    }
    if (isScopeError(err)) {
      // Brudd oppdaget rett før push: ingenting er pushet, oppgaven feiler.
      audit.record('scope_violation', contract.id, {
        attempt: attempt.attempt,
        stage: 'before_push',
        ...scopeAuditData(err),
      });
      const note = await quarantineBranch(session, attempt, worktree);
      return finishPublishFailure(session, attempt, `Scope-vakt før push: ${err.message}${note}`);
    }
    if (err instanceof TaskCancelledError || err instanceof DeadlineExceededError) {
      return session.fail(classifyFailure(err), message(err));
    }
    // Push eller PR feilet av andre grunner (nett, token, API), eller den samlede kjøretiden
    // er brukt opp. Arbeidet er ferdig og verifisert: `publish` prøver igjen.
    session.setPhase('completed');
    audit.record('pr_creation_skipped', contract.id, { reason: message(err) });
  } finally {
    await removeWorktree(config, worktree).catch(() => undefined);
  }
  return state;
}

function finishPublishFailure(session: Session, attempt: TaskAttempt, reason: string): TaskState {
  attempt.failureReason = reason.slice(0, 4000);
  attempt.failureKind = 'policy_violation';
  return session.fail('policy_violation', reason);
}

const TERMINAL_PHASES = new Set<TaskPhase>(['completed', 'failed', 'cancelled', 'pr_created']);

export function isTerminalPhase(phase: TaskPhase): boolean {
  return TERMINAL_PHASES.has(phase);
}

/**
 * Gjenopptar en lagret oppgave fra lagret steg. En godkjent plan gjenbrukes. Et uavsluttet
 * forsøk med commit fortsetter der det stoppet; uten commit ryddes det og teller ikke.
 * Oppgaver i terminal fase returneres uendret, unntatt feilede oppgaver med gjenopptakbar
 * feiltype (se RESUMABLE_FAILURES). Dry-run støttes ikke.
 */
export async function resumeTask(
  deps: RunTaskDeps,
  taskId: string,
  opts: RunTaskOptions = {}
): Promise<TaskState> {
  if (opts.dryRun) {
    throw new TaskStoreError(
      `Dry-run kan ikke gjenoppta oppgave "${taskId}". Kjør dry-run med en kontraktfil.`
    );
  }
  const state = deps.store.load(taskId);
  if (!isResumable(state)) {
    return state;
  }
  state.cancelled = false;
  return runTask(deps, state.contract, opts, state);
}

/**
 * Markerer en oppgave som kansellert. En kjøring som pågår, leser flagget fra disk (se
 * TaskRun) og stopper steget som kjører: agentprosessen eller containeren avsluttes. En
 * feilet oppgave som kunne vært gjenopptatt, blir endelig.
 */
export function cancelTask(store: TaskStore, taskId: string): TaskState {
  const state = store.load(taskId);
  if (isResumable(state)) {
    state.cancelled = true;
    state.phase = 'cancelled';
    state.failure = { kind: 'cancelled', reason: 'Kansellert av bruker.', at: nowIso() };
    state.updatedAt = nowIso();
    store.save(state);
  }
  return state;
}

export interface PublishTaskOptions {
  allowUnprotectedBase?: boolean;
}

/**
 * Oppretter PR for en fullført oppgave uten PR (`pr_creation_skipped`: nett, token eller
 * API feilet). Basegrenen sjekkes som ved run, agentgrenen festes i et worktree og må stå
 * på commiten orkestratoren laget, og git-konfigurasjonen må være uendret. Deretter kjører
 * samme push-vakter som ellers (scope, base på remote, hemmeligheter, PR-tekst).
 */
export async function publishTask(
  deps: RunTaskDeps,
  taskId: string,
  opts: PublishTaskOptions = {}
): Promise<TaskState> {
  const lock = deps.store.acquireLock(taskId);
  try {
    const state = deps.store.load(taskId);
    if (state.dryRun || state.phase !== 'completed' || state.prUrl !== null) {
      throw new TaskStoreError(
        `Oppgave "${taskId}" kan ikke publiseres (fase ${state.phase}${state.prUrl !== null ? `, PR finnes: ${state.prUrl}` : ''}). ` +
          '"publish" gjelder fullførte oppgaver der PR-opprettelsen feilet.'
      );
    }
    const attempt = [...state.attempts].reverse().find(attemptSucceeded);
    if (!attempt) {
      throw new TaskStoreError(`Oppgave "${taskId}" har ikke et vellykket forsøk å publisere.`);
    }
    const digest = state.security?.gitConfigDigest;
    if (digest === undefined) {
      throw new TaskStoreError(`Oppgave "${taskId}" mangler fingeravtrykk av git-konfigurasjonen.`);
    }
    const audit = openAuditLog(deps.config, deps.config.auditDir, taskId);
    try {
      const session = new Session(deps.config, deps.store, audit, state);
      audit.record('publish_requested', taskId, { attempt: attempt.attempt });
      await preflightBaseBranch(deps.config, state.contract, opts, audit);
      await assertGitConfigUnchanged(deps.config, digest);
      const worktree = await reopenSucceeded(session, attempt);
      const plan = attempt.plan ?? state.approvedPlan?.plan;
      if (!plan) throw new TaskStoreError(`Oppgave "${taskId}" mangler lagret plan.`);
      return await publishAttempt(session, null, attempt, plan, worktree, digest);
    } finally {
      await audit.close();
    }
  } finally {
    lock.release();
  }
}
