/**
 * Resume, retry, cancel, frist, budsjett og publish i pipelinen (P1-3, P1-2).
 *
 * Probene A3–A6 fra revisjonen (desember 2026) sto her som `it.fails`. De er lukket og
 * kjører nå som vanlige tester. Probe-ID, funn-ID og veikart-ID står i testnavnet.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeConfig } from '../helpers/config.js';
import type { OrchestratorConfig } from '../../src/config.js';
import type { TaskAttempt, TaskContract, TaskState } from '../../src/types.js';

vi.mock('../../src/orchestrator/planner.js', () => ({ planTask: vi.fn() }));
vi.mock('../../src/orchestrator/validator.js', () => ({ validatePlan: vi.fn() }));
vi.mock('../../src/orchestrator/worktree.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/orchestrator/worktree.js')>()),
  createWorktree: vi.fn(),
  removeWorktree: vi.fn(),
  deleteLocalBranch: vi.fn(),
  attachWorktree: vi.fn(),
  worktreeHead: vi.fn(),
}));
vi.mock('../../src/orchestrator/implementer.js', () => ({ implementTask: vi.fn() }));
vi.mock('../../src/orchestrator/readiness.js', () => ({ assertTaskReady: vi.fn() }));
vi.mock('../../src/orchestrator/reviewer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/orchestrator/reviewer.js')>()),
  reviewCode: vi.fn(),
}));
vi.mock('../../src/orchestrator/secondaryReviewer.js', () => ({
  needsSecondaryReview: vi.fn(),
  secondaryReviewCode: vi.fn(),
}));
vi.mock('../../src/orchestrator/verifier.js', () => ({ runVerify: vi.fn() }));
vi.mock('../../src/orchestrator/secretGate.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/orchestrator/secretGate.js')>()),
  assertBranchFreeOfSecrets: vi.fn(),
}));
vi.mock('../../src/orchestrator/commit.js', () => ({ commitImplementation: vi.fn() }));
vi.mock('../../src/sandbox/runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/sandbox/runner.js')>()),
  openRunner: vi.fn(),
}));
vi.mock('../../src/orchestrator/pr.js', () => ({ createTaskPullRequest: vi.fn() }));
vi.mock('../../src/security/scope.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/security/scope.js')>()),
  assertDiffWithinScope: vi.fn(),
}));
vi.mock('../../src/security/gitIntegrity.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/security/gitIntegrity.js')>()),
  gitConfigDigest: vi.fn(),
  assertGitConfigUnchanged: vi.fn(),
}));
vi.mock('../../src/security/baseProtection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/security/baseProtection.js')>()),
  assertBaseBranchProtected: vi.fn(),
}));

const { planTask } = await import('../../src/orchestrator/planner.js');
const { validatePlan } = await import('../../src/orchestrator/validator.js');
const {
  attachWorktree,
  BranchMovedError,
  createWorktree,
  deleteLocalBranch,
  removeWorktree,
  worktreeHead,
  WorktreeError,
} = await import('../../src/orchestrator/worktree.js');
const { implementTask } = await import('../../src/orchestrator/implementer.js');
const { reviewCode } = await import('../../src/orchestrator/reviewer.js');
const { needsSecondaryReview } = await import('../../src/orchestrator/secondaryReviewer.js');
const { runVerify } = await import('../../src/orchestrator/verifier.js');
const { assertBranchFreeOfSecrets } = await import('../../src/orchestrator/secretGate.js');
const { createTaskPullRequest } = await import('../../src/orchestrator/pr.js');
const { assertDiffWithinScope } = await import('../../src/security/scope.js');
const { gitConfigDigest, assertGitConfigUnchanged } =
  await import('../../src/security/gitIntegrity.js');
const { assertBaseBranchProtected } = await import('../../src/security/baseProtection.js');
const { commitImplementation } = await import('../../src/orchestrator/commit.js');
const { openRunner } = await import('../../src/sandbox/runner.js');
const {
  cancelTask,
  classifyFailure,
  isResumable,
  publishTask,
  resumeTask,
  runTask,
  stepRetries,
  TaskCancelledError,
} = await import('../../src/orchestrator/pipeline.js');
const { BudgetExceededError, DeadlineExceededError, RunBudgetExceededError } =
  await import('../../src/orchestrator/modelCall.js');
const { emptyResponse, ProviderCallError, ProviderUnavailableError } =
  await import('../../src/providers/provider.js');
const { SecretsDetectedError } = await import('../../src/orchestrator/secretGate.js');
const { ScopeViolationError } = await import('../../src/security/scope.js');
const { TaskStore, TaskStoreError } = await import('../../src/orchestrator/taskStore.js');
const { AuditLog } = await import('../../src/audit.js');

const TASK_ID = 'resume-test';
const HEAD = 'b'.repeat(40);
const plan = { summary: 'plan', steps: [], risks: [], filesExpectedToChange: ['a/x.ts'] };
const okReview = { reviewer: 'gemini' as const, approved: true, findings: [], raw: '' };
const okImpl = { ok: true, implementer: 'claude' as const, summary: 's', stderrTail: '' };

function contract(
  maxRetries: number,
  extra: Partial<TaskContract['constraints']> = {}
): TaskContract {
  return {
    id: TASK_ID,
    title: 'Resume',
    goal: 'g',
    scope: {
      description: 'x',
      allowedPaths: ['a/**'],
      disallowedPaths: [],
      allowProtectedPaths: [],
      immutablePaths: [],
    },
    acceptanceCriteria: ['x'],
    testRequirements: { commands: ['pnpm run lint'], mustPass: true },
    constraints: {
      maxRetries,
      timeoutMinutes: 10,
      allowedImplementers: ['claude'],
      reviewers: ['claude', 'gemini'],
      secondaryReviewers: ['codex', 'gemini'],
      requireIndependentReview: true,
      ...extra,
    },
    git: { baseBranch: 'main', branchPrefix: 'agent/' },
    metadata: { labels: [] },
  };
}

function attempt(overrides: Partial<TaskAttempt>): TaskAttempt {
  return {
    attempt: 1,
    startedAt: 'x',
    finishedAt: null,
    worktreePath: null,
    branchName: `agent/${TASK_ID}-1`,
    plan,
    planValidation: { approved: true, reasons: [] },
    review: null,
    secondaryReview: null,
    verify: null,
    failureReason: null,
    ...overrides,
  };
}

function storedState(c: TaskContract, attempts: TaskAttempt[], phase: TaskState['phase']) {
  return {
    contract: c,
    phase,
    createdAt: 'x',
    updatedAt: 'x',
    attempts,
    prUrl: null,
    cancelled: false,
    dryRun: false,
    security: { baseSha: 'c'.repeat(40), gitConfigDigest: 'd' },
    approvedPlan: { plan, validation: { approved: true, reasons: [] } },
  } satisfies TaskState;
}

/** Status slik en kjøring fra en eldre versjon etterlot den etter krasj under verifisering. */
function legacyCrashedDuringVerify(c: TaskContract, oldWorktree: string): TaskState {
  const s: TaskState = storedState(
    c,
    [attempt({ worktreePath: oldWorktree, review: okReview })],
    'verifying'
  );
  delete s.approvedPlan;
  return s;
}

const fakeRunner = {
  kind: 'docker' as const,
  agentBin: vi.fn(),
  availableAgents: vi.fn(),
  exec: vi.fn(),
  close: vi.fn(),
};

function eventTypes(config: OrchestratorConfig): string[] {
  return new AuditLog(config.auditDir, TASK_ID).readAll().map((e) => e.type);
}

describe('resume, retry og cancel (P1-3)', () => {
  let dir: string;
  let config: OrchestratorConfig;
  let store: InstanceType<typeof TaskStore>;

  beforeEach(() => {
    dir = mkdtempSync(resolve(tmpdir(), 'nokto-resume-'));
    config = fakeConfig({
      repoRoot: dir,
      stateDir: resolve(dir, 'state'),
      auditDir: resolve(dir, 'audit'),
      worktreeDir: resolve(dir, 'wts'),
    });
    store = new TaskStore(config.stateDir);
    vi.mocked(assertBaseBranchProtected).mockResolvedValue({
      branch: 'main',
      repo: 'x/y',
      ok: true,
      sources: [],
      problems: [],
      warnings: [],
    });
    vi.mocked(openRunner).mockResolvedValue(fakeRunner);
    fakeRunner.close.mockResolvedValue(undefined);
    vi.mocked(commitImplementation).mockResolvedValue({ committed: true, headSha: HEAD });
    vi.mocked(planTask).mockResolvedValue(plan);
    vi.mocked(validatePlan).mockResolvedValue({ approved: true, reasons: [] });
    let n = 0;
    vi.mocked(createWorktree).mockImplementation(async () => {
      n += 1;
      return { path: resolve(dir, `wt-${n}`), branch: `agent/x-${n}`, baseSha: 'c'.repeat(40) };
    });
    vi.mocked(attachWorktree).mockImplementation(async (_c, branch, path) => ({ path, branch }));
    vi.mocked(worktreeHead).mockResolvedValue(HEAD);
    vi.mocked(gitConfigDigest).mockResolvedValue('d');
    vi.mocked(assertGitConfigUnchanged).mockResolvedValue(undefined);
    vi.mocked(removeWorktree).mockResolvedValue(undefined);
    vi.mocked(deleteLocalBranch).mockResolvedValue(undefined);
    vi.mocked(runVerify).mockResolvedValue({ passed: true, commands: [] });
    vi.mocked(assertBranchFreeOfSecrets).mockResolvedValue({ gitleaks: 'clean' });
    vi.mocked(assertDiffWithinScope).mockResolvedValue({
      baseSha: 'c'.repeat(40),
      headSha: HEAD,
      files: ['a/x.ts'],
    });
    vi.mocked(implementTask).mockResolvedValue(okImpl);
    vi.mocked(reviewCode).mockResolvedValue(okReview);
    vi.mocked(needsSecondaryReview).mockReturnValue(false);
    vi.mocked(createTaskPullRequest).mockResolvedValue({ number: 1, url: 'u', htmlUrl: 'h' });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.clearAllMocks();
    delete process.env.AGENT_STEP_RETRIES;
  });

  describe('probene fra revisjonen', () => {
    it('A3 / F5 / P1-3: krasj i revieweren bruker ikke opp et implementeringsforsøk', async () => {
      vi.mocked(reviewCode).mockRejectedValueOnce(new Error('reviewer krasjet'));
      const state = await runTask({ config, store }, contract(1));
      expect(state.phase).toBe('pr_created');
      expect(implementTask).toHaveBeenCalledTimes(1);
      expect(reviewCode).toHaveBeenCalledTimes(2);
      expect(eventTypes(config)).toContain('step_retry');
    });

    it('A4 / F6 / P1-3: resume etter krasj i eneste forsøk fortsetter, og avbruddet teller ikke', async () => {
      store.save(legacyCrashedDuringVerify(contract(0), resolve(dir, 'wt-old')));
      const state = await resumeTask({ config, store }, TASK_ID);
      expect(state.phase).toBe('pr_created');
      expect(state.attempts[0]?.failureKind).toBe('interrupted');
      expect(state.attempts).toHaveLength(2);
      // Planen fra den eldre statusen gjenbrukes.
      expect(planTask).not.toHaveBeenCalled();
    });

    it('A5 / F6 / P1-3: resume rydder worktree og gren fra det avbrutte forsøket', async () => {
      const oldWorktree = resolve(dir, 'wt-old');
      store.save(legacyCrashedDuringVerify(contract(1), oldWorktree));
      await resumeTask({ config, store }, TASK_ID);
      const removed = vi.mocked(removeWorktree).mock.calls.map((call) => call[1].path);
      expect(removed).toContain(oldWorktree);
      expect(deleteLocalBranch).toHaveBeenCalledWith(config, `agent/${TASK_ID}-1`);
    });

    it('A6 / F7 / P1-3: cancel stopper en implementerer som kjører', async () => {
      let ranToCompletion = false;
      vi.mocked(implementTask).mockImplementation(async (ctx) => {
        const st = store.load(TASK_ID);
        st.cancelled = true;
        store.save(st);
        // Som en leverandør: kallet går gjennom guard og stoppes når signalet avbrytes.
        const work = new Promise<typeof okImpl>((done) => {
          const t = setTimeout(() => {
            ranToCompletion = true;
            done(okImpl);
          }, 5_000);
          ctx.run?.signal.addEventListener('abort', () => clearTimeout(t));
        });
        return ctx.run ? ctx.run.guard(work) : work;
      });
      const started = Date.now();
      const state = await runTask({ config, store }, contract(1), { cancelPollMs: 10 });
      expect(state.phase).toBe('cancelled');
      expect(state.failure?.kind).toBe('cancelled');
      expect(ranToCompletion).toBe(false);
      expect(Date.now() - started).toBeLessThan(4_000);
      expect(createTaskPullRequest).not.toHaveBeenCalled();
      expect(eventTypes(config)).toContain('task_cancelled');
    });
  });

  describe('resume fra lagret steg', () => {
    it('forsøk med commit og bestått gjennomgang: hopper over implementering og gjennomgang', async () => {
      store.save(
        storedState(
          contract(0),
          [
            attempt({
              worktreePath: resolve(dir, 'wt-gone'),
              step: 'reviewed',
              headSha: HEAD,
              implementer: 'claude',
              review: okReview,
            }),
          ],
          'verifying'
        )
      );
      const state = await resumeTask({ config, store }, TASK_ID);
      expect(state.phase).toBe('pr_created');
      expect(implementTask).not.toHaveBeenCalled();
      expect(reviewCode).not.toHaveBeenCalled();
      // Worktreet finnes ikke lenger: grenen festes på nytt, på commiten.
      expect(attachWorktree).toHaveBeenCalledWith(
        config,
        `agent/${TASK_ID}-1`,
        resolve(dir, 'wt-gone'),
        HEAD
      );
      // Vaktene kjøres på nytt.
      expect(assertDiffWithinScope).toHaveBeenCalledTimes(1);
      expect(assertBranchFreeOfSecrets).toHaveBeenCalledTimes(1);
      expect(runVerify).toHaveBeenCalledTimes(1);
      expect(eventTypes(config)).toContain('review_reused_on_resume');
    });

    it('eksisterende worktree på riktig commit gjenbrukes', async () => {
      const path = resolve(dir, 'wt-kept');
      mkdirSync(path);
      store.save(
        storedState(
          contract(0),
          [
            attempt({
              worktreePath: path,
              step: 'committed',
              headSha: HEAD,
              implementer: 'claude',
            }),
          ],
          'reviewing'
        )
      );
      const state = await resumeTask({ config, store }, TASK_ID);
      expect(state.phase).toBe('pr_created');
      expect(attachWorktree).not.toHaveBeenCalled();
      expect(worktreeHead).toHaveBeenCalledWith(path);
      expect(implementTask).not.toHaveBeenCalled();
      expect(reviewCode).toHaveBeenCalledTimes(1);
    });

    it('worktree på en annen commit stopper oppgaven som policy_violation', async () => {
      const path = resolve(dir, 'wt-moved');
      mkdirSync(path);
      vi.mocked(worktreeHead).mockResolvedValue('e'.repeat(40));
      store.save(
        storedState(
          contract(0),
          [
            attempt({
              worktreePath: path,
              step: 'committed',
              headSha: HEAD,
              implementer: 'claude',
            }),
          ],
          'reviewing'
        )
      );
      const state = await resumeTask({ config, store }, TASK_ID);
      expect(state.phase).toBe('failed');
      expect(state.failure?.kind).toBe('policy_violation');
      expect(isResumable(state)).toBe(false);
      expect(reviewCode).not.toHaveBeenCalled();
      expect(createTaskPullRequest).not.toHaveBeenCalled();
    });

    it('en gren som er flyttet, stopper oppgaven som policy_violation', async () => {
      vi.mocked(attachWorktree).mockRejectedValue(new BranchMovedError('grenen er flyttet'));
      store.save(
        storedState(
          contract(0),
          [attempt({ step: 'committed', headSha: HEAD, implementer: 'claude' })],
          'reviewing'
        )
      );
      const state = await resumeTask({ config, store }, TASK_ID);
      expect(state.failure?.kind).toBe('policy_violation');
      expect(state.attempts[0]?.failureKind).toBe('policy_violation');
      expect(createTaskPullRequest).not.toHaveBeenCalled();
    });

    it('en gren som mangler, gir et avbrutt forsøk og et nytt forsøk', async () => {
      vi.mocked(attachWorktree).mockRejectedValue(new WorktreeError('grenen finnes ikke'));
      store.save(
        storedState(
          contract(0),
          [attempt({ step: 'committed', headSha: HEAD, implementer: 'claude' })],
          'reviewing'
        )
      );
      const state = await resumeTask({ config, store }, TASK_ID);
      expect(state.phase).toBe('pr_created');
      expect(state.attempts[0]?.failureKind).toBe('interrupted');
      expect(implementTask).toHaveBeenCalledTimes(1);
      expect(eventTypes(config)).toContain('attempt_unrecoverable');
    });

    it('vellykket forsøk uten PR (krasj før push): resume går rett til PR', async () => {
      store.save(
        storedState(
          contract(0),
          [
            attempt({
              finishedAt: 'x',
              step: 'verified',
              headSha: HEAD,
              implementer: 'claude',
              review: okReview,
              verify: { passed: true, commands: [] },
            }),
          ],
          'verifying'
        )
      );
      const state = await resumeTask({ config, store }, TASK_ID);
      expect(state.phase).toBe('pr_created');
      expect(implementTask).not.toHaveBeenCalled();
      expect(runVerify).not.toHaveBeenCalled();
      expect(createTaskPullRequest).toHaveBeenCalledTimes(1);
    });
  });

  describe('feiltaksonomi', () => {
    it('leverandørfeil i gjennomgangen: steget prøves på nytt, deretter provider_error som kan gjenopptas', async () => {
      vi.mocked(reviewCode).mockRejectedValue(
        new ProviderCallError('claude feilet', emptyResponse('claude', {}))
      );
      const state = await runTask({ config, store }, contract(2));
      expect(state.phase).toBe('failed');
      expect(state.failure?.kind).toBe('provider_error');
      expect(isResumable(state)).toBe(true);
      expect(reviewCode).toHaveBeenCalledTimes(2);
      // Forsøket har en commit: det står uavsluttet, og grenen beholdes.
      const a = state.attempts[0];
      expect(a?.finishedAt).toBeNull();
      expect(a?.step).toBe('committed');
      expect(a?.headSha).toBe(HEAD);
      expect(deleteLocalBranch).not.toHaveBeenCalled();

      vi.mocked(reviewCode).mockResolvedValue(okReview);
      const resumed = await resumeTask({ config, store }, TASK_ID);
      expect(resumed.phase).toBe('pr_created');
      expect(implementTask).toHaveBeenCalledTimes(1);
      expect(attachWorktree).toHaveBeenCalledWith(config, 'agent/x-1', resolve(dir, 'wt-1'), HEAD);
      expect(resumed.failure).toBeNull();
    });

    it('AGENT_STEP_RETRIES=0: ingen nye forsøk på steget', async () => {
      process.env.AGENT_STEP_RETRIES = '0';
      vi.mocked(reviewCode).mockRejectedValue(new Error('krasj'));
      const state = await runTask({ config, store }, contract(2));
      expect(reviewCode).toHaveBeenCalledTimes(1);
      expect(state.failure?.kind).toBe('infra');
    });

    it('utilgjengelig leverandør prøves ikke på nytt og gir provider_unavailable', async () => {
      vi.mocked(planTask).mockRejectedValue(new ProviderUnavailableError('ingen claude'));
      const state = await runTask({ config, store }, contract(2));
      expect(planTask).toHaveBeenCalledTimes(1);
      expect(state.failure?.kind).toBe('provider_unavailable');
      expect(isResumable(state)).toBe(true);
      expect(state.attempts).toHaveLength(0);
    });

    it('frist nådd under implementering: forsøket teller ikke, oppgaven kan gjenopptas', async () => {
      vi.mocked(implementTask).mockRejectedValueOnce(new DeadlineExceededError('frist nådd'));
      const state = await runTask({ config, store }, contract(0));
      expect(state.failure?.kind).toBe('deadline_exceeded');
      expect(state.attempts[0]?.failureKind).toBe('interrupted');
      expect(isResumable(state)).toBe(true);

      const resumed = await resumeTask({ config, store }, TASK_ID);
      expect(resumed.phase).toBe('pr_created');
      expect(resumed.attempts).toHaveLength(2);
    });

    it('worktree-feil gir infra og et forsøk som ikke teller', async () => {
      vi.mocked(createWorktree).mockRejectedValueOnce(new Error('disk full'));
      const state = await runTask({ config, store }, contract(0));
      expect(state.failure?.kind).toBe('infra');
      expect(state.attempts[0]?.failureKind).toBe('interrupted');
      expect(implementTask).not.toHaveBeenCalled();
      const resumed = await resumeTask({ config, store }, TASK_ID);
      expect(resumed.phase).toBe('pr_created');
    });

    it('budsjett brukt opp: neste modellkall startes ikke, og oppgaven er endelig', async () => {
      vi.mocked(planTask).mockImplementation(async (ctx) => {
        ctx.run?.recordUsage(emptyResponse('claude', { ok: true, costUsd: 2 }));
        return plan;
      });
      const state = await runTask({ config, store }, contract(0, { maxCostUsd: 1 }));
      expect(state.failure?.kind).toBe('budget_exceeded');
      expect(isResumable(state)).toBe(false);
      expect(validatePlan).not.toHaveBeenCalled();
      expect(state.usage).toMatchObject({ costUsd: 2, calls: 1 });
      expect(store.load(TASK_ID).usage?.costUsd).toBe(2);
    });

    it('v2.1.0: kjøringens kostnadstak stopper uten å bruke opp et forsøk, og kan gjenopptas', async () => {
      vi.mocked(reviewCode).mockRejectedValueOnce(new RunBudgetExceededError('taket er nådd'));
      const stopped = await runTask({ config, store }, contract(0), { maxRunCostUsd: 1 });
      expect(stopped.failure?.kind).toBe('run_budget_exceeded');
      expect(isResumable(stopped)).toBe(true);
      expect(stopped.contract.constraints.maxCostUsd).toBeUndefined();

      const resumed = await resumeTask({ config, store }, TASK_ID);
      expect(resumed.phase).toBe('pr_created');
      // Implementeringen er betalt og lagret; bare gjennomgangen kjøres igjen.
      expect(implementTask).toHaveBeenCalledTimes(1);
      expect(resumed.attempts).toHaveLength(1);
    });

    it('P1-2: kjøretiden lagres og gjelder på tvers av resume; brukt opp er endelig', async () => {
      vi.mocked(implementTask).mockRejectedValueOnce(new DeadlineExceededError('frist nådd'));
      const first = await runTask({ config, store }, contract(0, { maxTotalMinutes: 60 }));
      expect(first.failure?.kind).toBe('deadline_exceeded');
      expect(isResumable(first)).toBe(true);
      expect(store.load(TASK_ID).activeMs).toBeGreaterThanOrEqual(0);

      // Som om den første kjøringen brukte hele timen.
      store.save({ ...store.load(TASK_ID), activeMs: 60 * 60_000 });
      const resumed = await resumeTask({ config, store }, TASK_ID);
      expect(resumed.failure?.kind).toBe('budget_exceeded');
      expect(resumed.failure?.reason).toMatch(/Samlet kjøretid .* \(60 min\)/);
      expect(resumed.activeMs).toBeGreaterThanOrEqual(60 * 60_000);
      expect(isResumable(resumed)).toBe(false);
      expect(implementTask).toHaveBeenCalledTimes(1);
    });

    it('P1-2: tiden brukt opp etter bestått verifisering: arbeidet beholdes for publish', async () => {
      vi.mocked(createTaskPullRequest).mockRejectedValueOnce(new Error('nett'));
      const done = await runTask({ config, store }, contract(0, { maxTotalMinutes: 60 }));
      expect(done.phase).toBe('completed');
      vi.mocked(createTaskPullRequest).mockClear();

      // Prosessen døde etter verifiseringen, og tiden er brukt opp.
      store.save({ ...store.load(TASK_ID), phase: 'verifying', activeMs: 60 * 60_000 });
      const resumed = await resumeTask({ config, store }, TASK_ID);
      expect(resumed.phase).toBe('completed');
      expect(createTaskPullRequest).not.toHaveBeenCalled();
      const published = await publishTask({ config, store }, TASK_ID);
      expect(published.phase).toBe('pr_created');
    });

    it('v2.1.0: en betalt plan gjenbrukes når kjøringen stoppet i valideringen', async () => {
      vi.mocked(validatePlan).mockRejectedValueOnce(new RunBudgetExceededError('taket er nådd'));
      const stopped = await runTask({ config, store }, contract(0));
      expect(stopped.failure?.kind).toBe('run_budget_exceeded');
      expect(stopped.approvedPlan).toBeUndefined();
      expect(implementTask).not.toHaveBeenCalled();

      const resumed = await resumeTask({ config, store }, TASK_ID);
      expect(resumed.phase).toBe('pr_created');
      expect(planTask).toHaveBeenCalledTimes(1);
      // Planen må fortsatt valideres før noen implementerer.
      expect(validatePlan).toHaveBeenCalledTimes(2);
      expect(resumed.draftPlan).toBeUndefined();
      expect(resumed.approvedPlan?.validation.approved).toBe(true);
    });

    it('avvist plan gir plan_rejected', async () => {
      vi.mocked(validatePlan).mockResolvedValue({ approved: false, reasons: ['nei'] });
      const state = await runTask({ config, store }, contract(0));
      expect(state.failure?.kind).toBe('plan_rejected');
      expect(isResumable(state)).toBe(false);
    });

    it('vanlige mislykkede forsøk teller, og siste feiltype blir oppgavens', async () => {
      vi.mocked(runVerify).mockResolvedValue({
        passed: false,
        commands: [
          {
            command: 'pnpm run lint',
            exitCode: 1,
            durationMs: 1,
            stdoutTail: '',
            stderrTail: '',
            passed: false,
          },
        ],
      });
      const state = await runTask({ config, store }, contract(1));
      expect(implementTask).toHaveBeenCalledTimes(2);
      expect(state.failure?.kind).toBe('verify_failed');
      expect(isResumable(state)).toBe(false);
      // Andre forsøk fikk tilbakemelding fra det første.
      expect(vi.mocked(implementTask).mock.calls[1]?.[4]).toMatch(/Verifisering feilet/);
    });

    it('classifyFailure', () => {
      expect(classifyFailure(new TaskCancelledError('x'))).toBe('cancelled');
      expect(classifyFailure(new DeadlineExceededError('x'))).toBe('deadline_exceeded');
      expect(classifyFailure(new BudgetExceededError('x'))).toBe('budget_exceeded');
      expect(classifyFailure(new RunBudgetExceededError('x'))).toBe('run_budget_exceeded');
      expect(classifyFailure(new ProviderUnavailableError('x'))).toBe('provider_unavailable');
      expect(classifyFailure(new ProviderCallError('x', emptyResponse('codex', {})))).toBe(
        'provider_error'
      );
      expect(classifyFailure(new SecretsDetectedError('x', 'before_push', ['p']))).toBe(
        'policy_violation'
      );
      expect(classifyFailure(new ScopeViolationError('x', []))).toBe('policy_violation');
      expect(classifyFailure(new Error('x'))).toBe('infra');
    });

    it('stepRetries leser AGENT_STEP_RETRIES og avviser ugyldige verdier', () => {
      expect(stepRetries({})).toBe(1);
      expect(stepRetries({ AGENT_STEP_RETRIES: '3' })).toBe(3);
      expect(() => stepRetries({ AGENT_STEP_RETRIES: '9' })).toThrow(/0–5/);
      expect(() => stepRetries({ AGENT_STEP_RETRIES: 'to' })).toThrow(/0–5/);
    });
  });

  describe('cancel', () => {
    it('en feilet oppgave som kunne gjenopptas, blir endelig', async () => {
      vi.mocked(planTask).mockRejectedValue(new ProviderUnavailableError('ingen claude'));
      await runTask({ config, store }, contract(0));
      const cancelled = cancelTask(store, TASK_ID);
      expect(cancelled.phase).toBe('cancelled');
      expect(cancelled.failure?.kind).toBe('cancelled');
      vi.mocked(planTask).mockClear();
      const again = await resumeTask({ config, store }, TASK_ID);
      expect(again.phase).toBe('cancelled');
      expect(planTask).not.toHaveBeenCalled();
    });

    it('en endelig feilet oppgave endres ikke', async () => {
      vi.mocked(validatePlan).mockResolvedValue({ approved: false, reasons: ['nei'] });
      await runTask({ config, store }, contract(0));
      const before = store.load(TASK_ID);
      expect(cancelTask(store, TASK_ID)).toEqual(before);
    });
  });

  describe('publish', () => {
    it('oppretter PR for en fullført oppgave der PR-opprettelsen feilet', async () => {
      vi.mocked(createTaskPullRequest).mockRejectedValueOnce(new Error('nettverksfeil'));
      const done = await runTask({ config, store }, contract(0));
      expect(done.phase).toBe('completed');
      expect(done.prUrl).toBeNull();

      const published = await publishTask({ config, store }, TASK_ID);
      expect(published.phase).toBe('pr_created');
      expect(published.prUrl).toBe('h');
      expect(attachWorktree).toHaveBeenCalledWith(config, 'agent/x-1', resolve(dir, 'wt-1'), HEAD);
      expect(assertGitConfigUnchanged).toHaveBeenLastCalledWith(config, 'd');
      expect(assertBaseBranchProtected).toHaveBeenCalledTimes(2);
      expect(implementTask).toHaveBeenCalledTimes(1);
    });

    it('avviser oppgaver som ikke er fullført uten PR', async () => {
      await runTask({ config, store }, contract(0));
      await expect(publishTask({ config, store }, TASK_ID)).rejects.toBeInstanceOf(TaskStoreError);
    });

    it('avviser forsøk uten lagret commit (eldre status)', async () => {
      const s = storedState(
        contract(0),
        [
          attempt({
            finishedAt: 'x',
            review: okReview,
            verify: { passed: true, commands: [] },
          }),
        ],
        'completed'
      );
      store.save(s);
      await expect(publishTask({ config, store }, TASK_ID)).rejects.toThrow(
        /mangler lagret commit/
      );
      expect(createTaskPullRequest).not.toHaveBeenCalled();
    });

    it('endret git-konfig stopper publisering før noe pushes', async () => {
      vi.mocked(createTaskPullRequest).mockRejectedValueOnce(new Error('nettverksfeil'));
      await runTask({ config, store }, contract(0));
      vi.mocked(assertGitConfigUnchanged).mockRejectedValueOnce(new Error('konfig endret'));
      await expect(publishTask({ config, store }, TASK_ID)).rejects.toThrow('konfig endret');
      expect(createTaskPullRequest).toHaveBeenCalledTimes(1);
    });
  });
});
