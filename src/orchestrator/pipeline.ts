import { resolve } from 'node:path';
import { AuditLog } from '../audit.js';
import { planTask } from './planner.js';
import { validatePlan } from './validator.js';
import {
  createWorktree,
  deleteLocalBranch,
  removeWorktree,
  type WorktreeHandle,
} from './worktree.js';
import { implementTask } from './implementer.js';
import { commitImplementation } from './commit.js';
import { reviewCode, reviewHasBlockers } from './reviewer.js';
import { needsSecondaryReview, secondaryReviewCode } from './secondaryReviewer.js';
import { runVerify } from './verifier.js';
import { createTaskPullRequest } from './pr.js';
import { assertBranchFreeOfSecrets, SecretsDetectedError } from './secretGate.js';
import { TaskStore, TaskStoreError } from './taskStore.js';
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
  ReviewResult,
  TaskAttempt,
  TaskContract,
  TaskPhase,
  TaskState,
  TaskPlan,
  VerifyResult,
} from '../types.js';

export class TaskCancelledError extends Error {}

/** En ny kjøring ble startet for en id som allerede har lagret status. Bruk resume. */
export class TaskAlreadyExistsError extends TaskStoreError {}

/**
 * En vakt stoppet oppgaven: scope-brudd, mulig hemmelighet i agentgrenen eller ingen
 * uavhengig gjennomgang. Ikke et vanlig mislykket forsøk: nye forsøk hjelper ikke, og
 * ingenting pushes. Med `quarantine` beholdes agentgrenen lokalt for manuell
 * gjennomgang; ellers slettes den.
 */
class TaskAbortError extends Error {
  constructor(
    message: string,
    readonly quarantine = false
  ) {
    super(message);
  }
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
   * status for en ekte kjøring. */
  dryRun?: boolean;
  /** Kjør selv om basegrenen ikke oppfyller kravene til grenbeskyttelse. Auditeres. */
  allowUnprotectedBase?: boolean;
  /**
   * Kjør implementerer og verifisering direkte på verten, uten Docker-sandbox. Agenten kan
   * da lese alt brukeren kan lese (HOME, ~/.config/gh, SSH-nøkler) og nå hele nettet.
   * Auditeres som `sandbox_disabled`. Uten denne feiler kjøringen lukket med
   * SandboxUnavailableError når sandboxen ikke kan startes.
   */
  unsafeHost?: boolean;
}

/** Navnerom for dry-run-status og -audit. */
export const DRY_RUN_NAMESPACE = 'dry-run';

function nowIso(): string {
  return new Date().toISOString();
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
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
  };
}

function buildFailureReason(
  implementerFailure: string | null,
  review: ReviewResult | null,
  secondaryReview: ReviewResult | null,
  verify: VerifyResult | null
): string {
  const parts: string[] = [];
  if (implementerFailure) parts.push(`Implementering: ${implementerFailure}`);
  if (review && (!review.approved || reviewHasBlockers(review))) {
    const blockers = review.findings.filter(
      (f) => f.severity === 'blocker' || f.severity === 'major'
    );
    parts.push(
      `Kodegjennomgang avvist: ${blockers.map((f) => `[${f.severity}] ${f.file ?? ''} ${f.summary}`).join(' | ') || 'ingen detaljer'}`
    );
  }
  if (secondaryReview && (!secondaryReview.approved || reviewHasBlockers(secondaryReview))) {
    const blockers = secondaryReview.findings.filter(
      (f) => f.severity === 'blocker' || f.severity === 'major'
    );
    parts.push(
      `Sekundær kontroll avvist: ${blockers.map((f) => `[${f.severity}] ${f.file ?? ''} ${f.summary}`).join(' | ') || 'ingen detaljer'}`
    );
  }
  if (verify && !verify.passed) {
    const failed = verify.commands.filter((c) => !c.passed);
    parts.push(
      `Verifisering feilet: ${failed.map((c) => `"${c.command}" (exit ${c.exitCode})`).join(', ')}`
    );
  }
  return parts.join('\n') || 'Ukjent feil.';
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

/** Synker og kaster TaskCancelledError dersom oppgaven er kansellert — av denne eller en annen prosess. */
function checkCancelled(store: TaskStore, state: TaskState): void {
  syncCancelledFromDisk(store, state);
  if (state.cancelled) {
    throw new TaskCancelledError(`Oppgave "${state.contract.id}" ble kansellert.`);
  }
}

export interface RunTaskDeps {
  config: OrchestratorConfig;
  store: TaskStore;
}

/**
 * Kjører hele 10-stegs arbeidsflyten for én oppgavekontrakt: planlegging →
 * validering → (implementering → gjennomgang → sekundær kontroll →
 * verifisering)* med begrenset antall forsøk → PR. Status lagres til disk
 * (TaskStore) og hendelser logges (AuditLog) etter hvert steg, slik at en
 * avbrutt kjøring kan gjenopptas med `resumeTask`.
 *
 * Før arbeidsflyten starter:
 * - Eksklusiv lås per oppgave-id (også for dry-run), så to kjøringer av samme
 *   oppgave aldri deler worktree, gren eller statusfil. Kaster TaskLockedError.
 * - En ny kjøring for en id med lagret status avvises (TaskAlreadyExistsError).
 * - Ekte kjøringer krever beskyttet basegren (BaseBranchProtectionError), med
 *   mindre `allowUnprotectedBase` er satt.
 * - Ekte kjøringer krever sandboxen (SandboxUnavailableError), med mindre `unsafeHost` er
 *   satt. Runneren lever like lenge som kjøringen og ryddes alltid opp.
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
      if (isTerminalPhase(fresh.phase)) return fresh;
      fresh.cancelled = false;
      startState = fresh;
    } else if (!dryRun && deps.store.exists(contract.id)) {
      throw new TaskAlreadyExistsError(
        `Oppgave "${contract.id}" har allerede lagret status. Bruk "resume ${contract.id}", ` +
          'eller gi kontrakten en ny id.'
      );
    }

    const store = dryRun ? deps.store.namespace(DRY_RUN_NAMESPACE) : deps.store;
    const audit = new AuditLog(
      dryRun ? resolve(deps.config.auditDir, DRY_RUN_NAMESPACE) : deps.config.auditDir,
      contract.id
    );

    let runner: Runner | null = null;
    if (!dryRun) {
      await preflightBaseBranch(deps.config, contract, opts, audit);
      runner = await openRunner(
        deps.config,
        contract.id,
        { unsafeHost: opts.unsafeHost === true },
        audit
      );
    }

    try {
      return await executeTask(deps.config, store, audit, contract, dryRun, runner, startState);
    } finally {
      await runner?.close();
    }
  } finally {
    lock.release();
  }
}

async function preflightBaseBranch(
  config: OrchestratorConfig,
  contract: TaskContract,
  opts: RunTaskOptions,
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

async function executeTask(
  config: OrchestratorConfig,
  store: TaskStore,
  audit: AuditLog,
  contract: TaskContract,
  dryRun: boolean,
  runner: Runner | null,
  resumeState?: TaskState
): Promise<TaskState> {
  const state: TaskState = resumeState ?? {
    contract,
    phase: 'created',
    createdAt: nowIso(),
    updatedAt: nowIso(),
    attempts: [],
    prUrl: null,
    cancelled: false,
    dryRun,
  };

  const setPhase = (phase: TaskPhase): void => {
    state.phase = phase;
    state.updatedAt = nowIso();
    persist(store, state);
    audit.record('phase_changed', contract.id, { phase });
  };

  try {
    let plan: TaskPlan;
    let planValidation: { approved: boolean; reasons: string[] };

    const lastAttemptWithPlan = state.attempts.at(-1);
    if (lastAttemptWithPlan?.plan && lastAttemptWithPlan.planValidation?.approved) {
      plan = lastAttemptWithPlan.plan;
      planValidation = lastAttemptWithPlan.planValidation;
      audit.record('plan_reused_on_resume', contract.id, {});
    } else {
      setPhase('planning');
      plan = await planTask(config, contract);
      audit.record('plan_created', contract.id, {
        summary: plan.summary,
        steps: plan.steps.length,
      });

      checkCancelled(store, state);
      planValidation = await validatePlan(config, contract, plan);
      audit.record('plan_validated', contract.id, {
        approved: planValidation.approved,
        reasons: planValidation.reasons,
      });

      if (!planValidation.approved) {
        setPhase('failed');
        audit.record('task_failed', contract.id, {
          reason: `Plan avvist: ${planValidation.reasons.join('; ')}`,
        });
        return state;
      }
      setPhase('plan_validated');
    }

    // Fingeravtrykk av git-konfigurasjonen før noen agent kjører i denne oppgaven. Låses
    // i state, så et resume ikke tar et nytt avtrykk av konfig agenten kan ha endret.
    state.security = state.security ?? {};
    if (state.security.gitConfigDigest === undefined) {
      state.security.gitConfigDigest = await gitConfigDigest(config);
      persist(store, state);
    }
    const configDigest = state.security.gitConfigDigest;

    const maxAttempts = contract.constraints.maxRetries + 1;
    let feedback: string | undefined;
    let succeeded = false;
    let successAttempt: TaskAttempt | null = null;
    let successWorktree: WorktreeHandle | null = null;

    for (let attemptNum = state.attempts.length + 1; attemptNum <= maxAttempts; attemptNum++) {
      checkCancelled(store, state);

      const attempt = newAttempt(attemptNum, plan, planValidation);
      state.attempts.push(attempt);
      setPhase('implementing');
      audit.record('attempt_started', contract.id, { attempt: attemptNum });

      // Agenten i et tidligere forsøk kan ha endret delt git-konfig (remote, fetch-refspec,
      // hooks, filter-drivere). Da kjøres ingen flere git-kall for oppgaven.
      try {
        await assertGitConfigUnchanged(config, configDigest);
      } catch (err) {
        if (!(err instanceof GitIntegrityError)) throw err;
        attempt.failureReason = `Git-integritet: ${err.message}`.slice(0, 4000);
        attempt.finishedAt = nowIso();
        audit.record('scope_violation', contract.id, {
          attempt: attemptNum,
          stage: 'before_worktree',
          ...scopeAuditData(err),
        });
        setPhase('failed');
        audit.record('task_failed', contract.id, { reason: attempt.failureReason });
        return state;
      }

      let worktree: WorktreeHandle;
      try {
        const lockedBase = state.security.baseSha;
        worktree = await createWorktree(
          config,
          contract.id,
          attemptNum,
          contract.git.branchPrefix,
          contract.git.baseBranch,
          lockedBase !== undefined ? { baseSha: lockedBase } : {}
        );
        if (lockedBase === undefined && worktree.baseSha !== undefined) {
          state.security.baseSha = worktree.baseSha;
        }
      } catch (err) {
        attempt.failureReason = `Worktree-opprettelse feilet: ${message(err)}`;
        attempt.finishedAt = nowIso();
        audit.record('worktree_failed', contract.id, { reason: attempt.failureReason });
        persist(store, state);
        continue;
      }
      attempt.worktreePath = worktree.path;
      attempt.branchName = worktree.branch;
      audit.record('worktree_created', contract.id, {
        path: worktree.path,
        branch: worktree.branch,
      });
      persist(store, state);

      if (dryRun) {
        attempt.finishedAt = nowIso();
        audit.record('dry_run_stub', contract.id, {
          note: 'Stoppet før implementering — kun planlegging/validering/worktree testet.',
        });
        await removeWorktree(config, worktree).catch(() => undefined);
        await deleteLocalBranch(config, worktree.branch).catch(() => undefined);
        setPhase('completed');
        return state;
      }

      let review: ReviewResult | null = null;
      let secondaryReview: ReviewResult | null = null;
      let verify: VerifyResult | null = null;
      let implFailure: string | null = null;

      try {
        if (runner === null) throw new Error('Ingen runner for implementering.');
        const implResult = await implementTask(
          config,
          contract,
          plan,
          worktree.path,
          runner,
          feedback
        );
        audit.record('implementation_finished', contract.id, {
          implementer: implResult.implementer,
          ok: implResult.ok,
        });

        if (!implResult.ok) {
          implFailure =
            `${implResult.implementer}: ${implResult.stderrTail || implResult.summary || 'ukjent feil'}`.slice(
              0,
              2000
            );
        } else {
          // Orkestratoren committer agentens endringer, så scope-vakt, skanning, gjennomgang
          // og push ser nøyaktig samme commit. Git-konfigen sjekkes først: `git add` kjører
          // clean-filtre derfra, og agenten (på verten) kan ha skrevet i den.
          // Scope-vakt: den faktiske diffen (ikke planen) mot allowedPaths/disallowedPaths
          // før noen gjennomgang. Kjøres for hvert forsøk, også etter korrigeringer.
          let scope: ScopeCheckResult;
          try {
            await assertGitConfigUnchanged(config, configDigest);
            const commit = await commitImplementation(
              config,
              contract,
              worktree,
              attemptNum,
              implResult.implementer
            );
            audit.record('implementation_committed', contract.id, {
              attempt: attemptNum,
              committed: commit.committed,
              head: commit.headSha,
            });
            scope = await assertDiffWithinScope(config, contract, worktree);
            audit.record('scope_check_passed', contract.id, {
              attempt: attemptNum,
              files: scope.files.length,
            });
          } catch (err) {
            if (!isScopeError(err)) throw err;
            audit.record('scope_violation', contract.id, {
              attempt: attemptNum,
              stage: 'after_implementation',
              ...scopeAuditData(err),
            });
            throw new TaskAbortError(`Scope-vakt: ${err.message}`);
          }

          // Hemmelighetsporten: hver commit (patch, melding, forfatter) skannes før
          // diffen sendes til en gjennomgangsleverandør. Treff stopper oppgaven, og
          // grenen beholdes lokalt i karantene.
          try {
            await assertBranchFreeOfSecrets(
              worktree.path,
              scope.baseSha,
              scope.headSha,
              'before_review'
            );
          } catch (err) {
            if (err instanceof SecretsDetectedError) {
              audit.record('secret_detected', contract.id, {
                attempt: attemptNum,
                stage: err.stage,
                patterns: err.patterns,
                quarantinedBranch: worktree.branch,
              });
              throw new TaskAbortError(
                `${err.message} Grenen ${worktree.branch} er beholdt lokalt i karantene.`,
                true
              );
            }
            if (!isScopeError(err)) throw err;
            audit.record('scope_violation', contract.id, {
              attempt: attemptNum,
              stage: 'secret_scan',
              ...scopeAuditData(err),
            });
            throw new TaskAbortError(`Hemmelighetsskanning: ${err.message}`);
          }
          audit.record('secret_scan_passed', contract.id, { attempt: attemptNum });

          checkCancelled(store, state);
          setPhase('reviewing');
          // Diffen til gjennomgang er nøyaktig den sjekkede og skannede commiten.
          review = await reviewCode(
            config,
            contract,
            plan,
            worktree.path,
            scope.baseSha,
            scope.headSha
          );
          attempt.review = review;
          audit.record('review_finished', contract.id, {
            reviewer: review.reviewer,
            approved: review.approved,
            findings: review.findings.length,
          });

          if (needsSecondaryReview(implResult.implementer, review)) {
            checkCancelled(store, state);
            setPhase('secondary_review');
            secondaryReview = await secondaryReviewCode(
              config,
              contract,
              plan,
              worktree.path,
              scope.baseSha,
              scope.headSha
            );
            attempt.secondaryReview = secondaryReview;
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

          // Minst én gjennomgang må komme fra en annen leverandør enn implementereren.
          // Mangler den, hjelper ikke nye forsøk: oppgaven stoppes før verifisering og PR.
          const implementer = implResult.implementer;
          const independent =
            review.reviewer !== implementer ||
            (secondaryReview !== null && secondaryReview.reviewer !== implementer);
          if (!independent) {
            if (contract.constraints.requireIndependentReview) {
              audit.record('independent_review_missing', contract.id, {
                attempt: attemptNum,
                implementer,
                reviewer: review.reviewer,
              });
              throw new TaskAbortError(
                `Ingen uavhengig gjennomgang: implementereren (${implementer}) gjennomgikk sin egen endring, og ingen sekundær leverandør (${contract.constraints.secondaryReviewers.join(', ')}) var tilgjengelig. Kjør "doctor" for detaljer.`
              );
            }
            audit.record('independent_review_waived', contract.id, {
              attempt: attemptNum,
              implementer,
              reviewer: review.reviewer,
            });
          }

          const reviewOk = review.approved && !reviewHasBlockers(review);
          const secondaryOk =
            !secondaryReview || (secondaryReview.approved && !reviewHasBlockers(secondaryReview));

          if (reviewOk && secondaryOk) {
            checkCancelled(store, state);
            setPhase('verifying');
            verify = await runVerify(config, contract, worktree.path, runner);
            attempt.verify = verify;
            audit.record('verify_finished', contract.id, { passed: verify.passed });

            if (verify.passed) {
              attempt.finishedAt = nowIso();
              succeeded = true;
              successAttempt = attempt;
              successWorktree = worktree;
              persist(store, state);
              break;
            }
          }
        }
      } catch (err) {
        if (err instanceof TaskCancelledError) throw err;
        if (err instanceof TaskAbortError) {
          attempt.failureReason = err.message.slice(0, 4000);
          attempt.finishedAt = nowIso();
          await removeWorktree(config, worktree).catch(() => undefined);
          if (!err.quarantine) {
            await deleteLocalBranch(config, worktree.branch).catch(() => undefined);
          }
          setPhase('failed');
          audit.record('task_failed', contract.id, { reason: attempt.failureReason });
          return state;
        }
        implFailure = implFailure ?? message(err);
      }

      attempt.failureReason = buildFailureReason(implFailure, review, secondaryReview, verify);
      feedback = attempt.failureReason;
      attempt.finishedAt = nowIso();
      audit.record('attempt_failed', contract.id, {
        attempt: attemptNum,
        reason: attempt.failureReason,
      });

      await removeWorktree(config, worktree).catch(() => undefined);
      await deleteLocalBranch(config, worktree.branch).catch(() => undefined);

      if (attemptNum < maxAttempts) {
        setPhase('retry_pending');
      }
      persist(store, state);
    }

    if (!succeeded || !successAttempt || !successWorktree) {
      setPhase('failed');
      audit.record('task_failed', contract.id, {
        reason:
          state.attempts.at(-1)?.failureReason ??
          `Ingen forsøk lyktes innen ${maxAttempts} forsøk.`,
      });
      return state;
    }

    try {
      const pr = await createTaskPullRequest(
        config,
        contract,
        plan,
        successAttempt.review as ReviewResult,
        successAttempt.secondaryReview,
        successAttempt.verify as VerifyResult,
        successWorktree,
        { gitConfigDigest: configDigest }
      );
      state.prUrl = pr.htmlUrl;
      setPhase('pr_created');
      audit.record('pr_created', contract.id, { url: pr.htmlUrl, number: pr.number });
    } catch (err) {
      if (err instanceof SecretsDetectedError) {
        // Hemmelighet i commitene eller PR-teksten: ingenting er pushet eller opprettet.
        // Grenen beholdes lokalt i karantene.
        successAttempt.failureReason =
          `${err.message} Grenen ${successWorktree.branch} er beholdt lokalt i karantene.`.slice(
            0,
            4000
          );
        audit.record('secret_detected', contract.id, {
          attempt: successAttempt.attempt,
          stage: err.stage,
          patterns: err.patterns,
          quarantinedBranch: successWorktree.branch,
        });
        setPhase('failed');
        audit.record('task_failed', contract.id, { reason: successAttempt.failureReason });
      } else if (isScopeError(err)) {
        // Brudd oppdaget rett før push: ingenting er pushet, oppgaven feiler.
        successAttempt.failureReason = `Scope-vakt før push: ${err.message}`.slice(0, 4000);
        audit.record('scope_violation', contract.id, {
          attempt: successAttempt.attempt,
          stage: 'before_push',
          ...scopeAuditData(err),
        });
        await deleteLocalBranch(config, successWorktree.branch).catch(() => undefined);
        setPhase('failed');
        audit.record('task_failed', contract.id, { reason: successAttempt.failureReason });
      } else {
        setPhase('completed');
        audit.record('pr_creation_skipped', contract.id, { reason: message(err) });
      }
    } finally {
      await removeWorktree(config, successWorktree).catch(() => undefined);
    }

    return state;
  } catch (err) {
    if (err instanceof TaskCancelledError) {
      state.cancelled = true;
      setPhase('cancelled');
      audit.record('task_cancelled', contract.id, {});
      return state;
    }
    setPhase('failed');
    audit.record('task_failed', contract.id, { reason: message(err) });
    return state;
  }
}

const TERMINAL_PHASES = new Set<TaskPhase>(['completed', 'failed', 'cancelled', 'pr_created']);

export function isTerminalPhase(phase: TaskPhase): boolean {
  return TERMINAL_PHASES.has(phase);
}

/**
 * Gjenopptar en tidligere lagret oppgave — steg 1/2 hoppes over dersom en godkjent plan
 * allerede finnes. En oppgave i terminal fase returneres uendret. Dry-run støttes ikke.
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
  if (isTerminalPhase(state.phase)) {
    return state;
  }
  state.cancelled = false;
  return runTask(deps, state.contract, opts, state);
}

/** Markerer en oppgave som kansellert. Selve kjøringen sjekker dette flagget mellom hvert steg. */
export function cancelTask(store: TaskStore, taskId: string): TaskState {
  const state = store.load(taskId);
  if (!isTerminalPhase(state.phase)) {
    state.cancelled = true;
    state.phase = 'cancelled';
    state.updatedAt = nowIso();
    store.save(state);
  }
  return state;
}
