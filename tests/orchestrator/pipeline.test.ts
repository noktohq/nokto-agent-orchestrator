import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrchestratorConfig } from '../../src/config.js';
import { ProviderUnavailableError } from '../../src/providers/provider.js';
import type { TaskContract } from '../../src/types.js';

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
vi.mock('../../src/security/quarantine.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/security/quarantine.js')>()),
  createQuarantineBundle: vi.fn(),
}));
vi.mock('../../src/security/baseProtection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/security/baseProtection.js')>()),
  assertBaseBranchProtected: vi.fn(),
  checkBaseBranchProtection: vi.fn(),
}));

const { planTask } = await import('../../src/orchestrator/planner.js');
const { validatePlan } = await import('../../src/orchestrator/validator.js');
const { createWorktree, removeWorktree, deleteLocalBranch } =
  await import('../../src/orchestrator/worktree.js');
const { implementTask } = await import('../../src/orchestrator/implementer.js');
const { assertTaskReady } = await import('../../src/orchestrator/readiness.js');
const { reviewCode } = await import('../../src/orchestrator/reviewer.js');
const { needsSecondaryReview, secondaryReviewCode } =
  await import('../../src/orchestrator/secondaryReviewer.js');
const { runVerify } = await import('../../src/orchestrator/verifier.js');
const { assertBranchFreeOfSecrets, SecretsDetectedError } =
  await import('../../src/orchestrator/secretGate.js');
const { createTaskPullRequest } = await import('../../src/orchestrator/pr.js');
const { assertDiffWithinScope, ScopeViolationError, ScopeInspectionError } =
  await import('../../src/security/scope.js');
const { gitConfigDigest, assertGitConfigUnchanged, GitIntegrityError } =
  await import('../../src/security/gitIntegrity.js');
const { assertBaseBranchProtected, checkBaseBranchProtection, BaseBranchProtectionError } =
  await import('../../src/security/baseProtection.js');
const { createQuarantineBundle, QuarantineError } =
  await import('../../src/security/quarantine.js');
const { commitImplementation } = await import('../../src/orchestrator/commit.js');
const { openRunner, SandboxUnavailableError } = await import('../../src/sandbox/runner.js');
const { AuditLog } = await import('../../src/audit.js');
const { runTask, resumeTask, TaskAlreadyExistsError, DRY_RUN_NAMESPACE } =
  await import('../../src/orchestrator/pipeline.js');
const { TaskStore, TaskLockedError, TaskStoreError } =
  await import('../../src/orchestrator/taskStore.js');

const protectedReport = {
  branch: 'main',
  repo: 'x/y',
  ok: true,
  sources: ['ruleset:pull_request', 'ruleset:non_fast_forward'],
  problems: [],
  warnings: [],
};

function contract(overrides: Partial<TaskContract['constraints']> = {}): TaskContract {
  return {
    id: 'pipeline-test',
    title: 'Pipeline test',
    goal: 'Test hele arbeidsflyten',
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
      maxRetries: 1,
      timeoutMinutes: 10,
      allowedImplementers: ['claude'],
      reviewers: ['claude', 'gemini'],
      secondaryReviewers: ['codex', 'gemini'],
      requireIndependentReview: true,
      ...overrides,
    },
    git: { baseBranch: 'main', branchPrefix: 'agent/' },
    metadata: { labels: [] },
  };
}

const plan = { summary: 'plan', steps: [], risks: [], filesExpectedToChange: ['a/x.ts'] };
const okReview = { reviewer: 'gemini' as const, approved: true, findings: [], raw: '' };
const okVerify = { passed: true, commands: [] };

/** Runner-stub: pipelinen sender den videre til implementerer og verifisering. */
const fakeRunner = {
  kind: 'docker' as const,
  agentBin: vi.fn(),
  availableAgents: vi.fn(),
  exec: vi.fn(),
  close: vi.fn(),
};

describe('runTask (pipeline, med mockede agent-leverandører)', () => {
  let dir: string;
  let config: OrchestratorConfig;

  beforeEach(() => {
    dir = mkdtempSync(resolve(tmpdir(), 'nokto-pipeline-'));
    config = {
      repoRoot: dir,
      stateDir: resolve(dir, 'state'),
      auditDir: resolve(dir, 'audit'),
      worktreeDir: resolve(dir, 'worktrees'),
      claudeBin: 'claude',
      claudeModel: undefined,
      claudeMaxBudgetUsd: undefined,
      claudeTimeoutSec: 900,
      codexBin: 'codex',
      codexModel: undefined,
      codexSandbox: 'workspace-write',
      codexTimeoutSec: 1800,
      geminiApiKey: undefined,
      geminiModel: 'gemini-3.6-flash',
      geminiTimeoutSec: 600,
      githubToken: undefined,
      githubApiBase: 'https://api.github.com',
      githubOwner: undefined,
      githubRepo: undefined,
    };

    vi.mocked(openRunner).mockResolvedValue(fakeRunner);
    fakeRunner.close.mockResolvedValue(undefined);
    vi.mocked(createQuarantineBundle).mockImplementation(async (_config, opts) => ({
      path: resolve(dir, 'audit', 'quarantine', `${opts.taskId}-attempt-${opts.attempt}.bundle`),
      sha256: 'c'.repeat(64),
      bytes: 123,
      branch: opts.branch,
      head: 'b'.repeat(40),
      base: opts.baseSha,
    }));
    vi.mocked(commitImplementation).mockResolvedValue({ committed: true, headSha: 'b'.repeat(40) });
    vi.mocked(planTask).mockResolvedValue(plan);
    vi.mocked(validatePlan).mockResolvedValue({ approved: true, reasons: [] });
    let attemptCounter = 0;
    vi.mocked(createWorktree).mockImplementation(async () => {
      attemptCounter += 1;
      return {
        path: resolve(dir, `wt-${attemptCounter}`),
        branch: `agent/x-${attemptCounter}`,
        baseSha: `${attemptCounter}`.repeat(40),
      };
    });
    vi.mocked(gitConfigDigest).mockResolvedValue('digest-1');
    vi.mocked(assertGitConfigUnchanged).mockResolvedValue(undefined);
    vi.mocked(removeWorktree).mockResolvedValue(undefined);
    vi.mocked(deleteLocalBranch).mockResolvedValue(undefined);
    vi.mocked(needsSecondaryReview).mockReturnValue(false);
    vi.mocked(reviewCode).mockResolvedValue(okReview);
    vi.mocked(runVerify).mockResolvedValue(okVerify);
    vi.mocked(assertBranchFreeOfSecrets).mockResolvedValue({ gitleaks: 'clean' });
    vi.mocked(assertDiffWithinScope).mockResolvedValue({
      baseSha: 'a'.repeat(40),
      headSha: 'b'.repeat(40),
      files: ['a/x.ts'],
    });
    vi.mocked(createTaskPullRequest).mockResolvedValue({
      number: 1,
      url: 'https://api.github.com/repos/x/y/pulls/1',
      htmlUrl: 'https://github.com/x/y/pull/1',
    });
    vi.mocked(assertBaseBranchProtected).mockResolvedValue(protectedReport);
    vi.mocked(checkBaseBranchProtection).mockResolvedValue(protectedReport);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it('dry-run stopper før implementering — ingen PR, implementTask kalles aldri', async () => {
    const store = new TaskStore(config.stateDir);
    const c = contract();
    const state = await runTask({ config, store }, c, { dryRun: true });

    expect(state.phase).toBe('completed');
    expect(implementTask).not.toHaveBeenCalled();
    expect(createTaskPullRequest).not.toHaveBeenCalled();
    expect(createWorktree).toHaveBeenCalledTimes(1);
    expect(removeWorktree).toHaveBeenCalledTimes(1);
    // Dry-run lagres i eget navnerom, ikke som ekte status, og krever ikke beskyttet base.
    expect(store.exists(c.id)).toBe(false);
    expect(store.namespace(DRY_RUN_NAMESPACE).load(c.id).dryRun).toBe(true);
    expect(assertBaseBranchProtected).not.toHaveBeenCalled();
    expect(new AuditLog(resolve(config.auditDir, DRY_RUN_NAMESPACE), c.id).readAll()).not.toEqual(
      []
    );
    expect(new AuditLog(config.auditDir, c.id).readAll()).toEqual([]);
  });

  describe('statusintegritet og låsing', () => {
    function okImplementation(): void {
      vi.mocked(implementTask).mockResolvedValue({
        ok: true,
        implementer: 'claude',
        summary: 'ok',
        stderrTail: '',
      });
    }

    it('dry-run overskriver ikke status for en ferdig oppgave med samme id (probe A2)', async () => {
      okImplementation();
      const store = new TaskStore(config.stateDir);
      const c = contract();
      const real = await runTask({ config, store }, c);
      expect(real.phase).toBe('pr_created');

      const dry = await runTask({ config, store }, c, { dryRun: true });
      expect(dry.phase).toBe('completed');

      const after = store.load(c.id);
      expect(after.phase).toBe('pr_created');
      expect(after.prUrl).toBe('https://github.com/x/y/pull/1');
      expect(after.dryRun).toBe(false);
    });

    it('ny kjøring for en id med lagret status avvises uten å endre status', async () => {
      okImplementation();
      const store = new TaskStore(config.stateDir);
      const c = contract();
      await runTask({ config, store }, c);
      vi.mocked(planTask).mockClear();

      await expect(runTask({ config, store }, c)).rejects.toBeInstanceOf(TaskAlreadyExistsError);
      expect(planTask).not.toHaveBeenCalled();
      expect(store.load(c.id).phase).toBe('pr_created');
    });

    it('avviser en kjøring når oppgaven er låst av en annen levende prosess', async () => {
      const store = new TaskStore(config.stateDir);
      const lock = store.acquireLock('pipeline-test');
      try {
        await expect(runTask({ config, store }, contract())).rejects.toBeInstanceOf(
          TaskLockedError
        );
        await expect(
          runTask({ config, store }, contract(), { dryRun: true })
        ).rejects.toBeInstanceOf(TaskLockedError);
        expect(planTask).not.toHaveBeenCalled();
      } finally {
        lock.release();
      }
    });

    it('slipper låsen etter fullført kjøring og etter feil i preflight', async () => {
      okImplementation();
      const store = new TaskStore(config.stateDir);
      vi.mocked(assertBaseBranchProtected).mockRejectedValueOnce(
        new BaseBranchProtectionError('ubeskyttet')
      );
      await expect(runTask({ config, store }, contract())).rejects.toThrow('ubeskyttet');
      store.acquireLock('pipeline-test').release();

      await runTask({ config, store }, contract());
      store.acquireLock('pipeline-test').release();
    });

    it('resume med dry-run avvises, og resume av en ferdig oppgave endrer ingenting', async () => {
      okImplementation();
      const store = new TaskStore(config.stateDir);
      const c = contract();
      await runTask({ config, store }, c);
      const before = store.load(c.id);
      vi.mocked(planTask).mockClear();

      await expect(resumeTask({ config, store }, c.id, { dryRun: true })).rejects.toBeInstanceOf(
        TaskStoreError
      );
      const resumed = await resumeTask({ config, store }, c.id);
      expect(resumed).toEqual(before);
      expect(store.load(c.id)).toEqual(before);
      expect(planTask).not.toHaveBeenCalled();
    });
  });

  describe('grenbeskyttelse (preflight)', () => {
    it('ubeskyttet base stopper kjøringen før planlegging, uten lagret status', async () => {
      vi.mocked(assertBaseBranchProtected).mockRejectedValueOnce(
        new BaseBranchProtectionError('Force-push til basegrenen er ikke blokkert.')
      );
      const store = new TaskStore(config.stateDir);
      await expect(runTask({ config, store }, contract())).rejects.toBeInstanceOf(
        BaseBranchProtectionError
      );
      expect(planTask).not.toHaveBeenCalled();
      expect(store.exists('pipeline-test')).toBe(false);
      expect(assertBaseBranchProtected).toHaveBeenCalledWith(config, 'main');
      const events = new AuditLog(config.auditDir, 'pipeline-test').readAll();
      expect(events.map((e) => e.type)).toEqual(['base_protection_failed']);
      expect(events[0]?.['reason']).toMatch(/Force-push/);
    });

    it('en oppgave som ikke kan nå PR, stopper før den betalte planleggingen', async () => {
      vi.mocked(assertTaskReady).mockRejectedValueOnce(
        new ProviderUnavailableError('codex: bwrap: No permissions')
      );
      const state = await runTask({ config, store: new TaskStore(config.stateDir) }, contract());
      expect(state.phase).toBe('failed');
      expect(state.failure).toMatchObject({ kind: 'provider_unavailable' });
      expect(state.failure?.reason).toContain('bwrap');
      expect(planTask).not.toHaveBeenCalled();
      expect(createWorktree).not.toHaveBeenCalled();
    });

    it('vellykket sjekk auditeres med kildene', async () => {
      vi.mocked(implementTask).mockResolvedValue({
        ok: true,
        implementer: 'claude',
        summary: 'ok',
        stderrTail: '',
      });
      const store = new TaskStore(config.stateDir);
      await runTask({ config, store }, contract());
      const events = new AuditLog(config.auditDir, 'pipeline-test').readAll();
      const verified = events.find((e) => e.type === 'base_protection_verified');
      expect(verified).toMatchObject({ branch: 'main', sources: protectedReport.sources });
    });

    it('allowUnprotectedBase overstyrer og auditerer hva som mangler', async () => {
      vi.mocked(implementTask).mockResolvedValue({
        ok: true,
        implementer: 'claude',
        summary: 'ok',
        stderrTail: '',
      });
      vi.mocked(checkBaseBranchProtection).mockResolvedValueOnce({
        branch: 'main',
        repo: null,
        ok: false,
        sources: [],
        problems: ['GITHUB_TOKEN er ikke satt, så grenbeskyttelsen kan ikke verifiseres.'],
        warnings: [],
      });
      const store = new TaskStore(config.stateDir);
      const state = await runTask({ config, store }, contract(), { allowUnprotectedBase: true });

      expect(state.phase).toBe('pr_created');
      expect(assertBaseBranchProtected).not.toHaveBeenCalled();
      const events = new AuditLog(config.auditDir, 'pipeline-test').readAll();
      const overridden = events.find((e) => e.type === 'base_protection_overridden');
      expect(overridden).toMatchObject({ branch: 'main', protected: false });
      expect(overridden?.['problems']).toEqual([expect.stringMatching(/GITHUB_TOKEN/)]);
    });
  });

  it('lykkes ved første forsøk og oppretter PR', async () => {
    vi.mocked(implementTask).mockResolvedValue({
      ok: true,
      implementer: 'claude',
      summary: 'ferdig',
      stderrTail: '',
    });
    const store = new TaskStore(config.stateDir);
    const state = await runTask({ config, store }, contract());

    expect(state.phase).toBe('pr_created');
    expect(state.prUrl).toBe('https://github.com/x/y/pull/1');
    expect(state.attempts).toHaveLength(1);
    expect(removeWorktree).toHaveBeenCalledTimes(1);
  });

  it('prøver på nytt etter en feilet implementering og lykkes på forsøk 2', async () => {
    vi.mocked(implementTask)
      .mockResolvedValueOnce({ ok: false, implementer: 'claude', summary: '', stderrTail: 'boom' })
      .mockResolvedValueOnce({
        ok: true,
        implementer: 'claude',
        summary: 'ferdig',
        stderrTail: '',
      });

    const store = new TaskStore(config.stateDir);
    const state = await runTask({ config, store }, contract({ maxRetries: 1 }));

    expect(state.attempts).toHaveLength(2);
    expect(state.attempts[0]?.failureReason).toContain('boom');
    expect(state.phase).toBe('pr_created');
    expect(createWorktree).toHaveBeenCalledTimes(2);
  });

  it('feiler permanent når alle forsøk er brukt opp', async () => {
    vi.mocked(implementTask).mockResolvedValue({
      ok: false,
      implementer: 'claude',
      summary: '',
      stderrTail: 'alltid feil',
    });

    const store = new TaskStore(config.stateDir);
    const state = await runTask({ config, store }, contract({ maxRetries: 0 }));

    expect(state.phase).toBe('failed');
    expect(state.attempts).toHaveLength(1);
    expect(createTaskPullRequest).not.toHaveBeenCalled();
  });

  it('avviser planen når validering feiler — ingen forsøk kjøres', async () => {
    vi.mocked(validatePlan).mockResolvedValue({ approved: false, reasons: ['bryter scope'] });
    const store = new TaskStore(config.stateDir);
    const state = await runTask({ config, store }, contract());

    expect(state.phase).toBe('failed');
    expect(state.attempts).toHaveLength(0);
    expect(implementTask).not.toHaveBeenCalled();
  });

  it('avbryter kjøringen når en annen prosess kansellerer mellom forsøk', async () => {
    vi.mocked(implementTask).mockResolvedValue({
      ok: false,
      implementer: 'claude',
      summary: '',
      stderrTail: 'boom',
    });

    const store = new TaskStore(config.stateDir);
    const c = contract({ maxRetries: 3 });

    vi.mocked(removeWorktree).mockImplementationOnce(async () => {
      const state = store.load(c.id);
      state.cancelled = true;
      store.save(state);
    });

    const state = await runTask({ config, store }, c);

    expect(state.phase).toBe('cancelled');
    expect(state.attempts).toHaveLength(1);
    expect(createWorktree).toHaveBeenCalledTimes(1);
  });

  it('kjører sekundær kontroll når needsSecondaryReview er true, og respekterer avvisning', async () => {
    vi.mocked(implementTask).mockResolvedValue({
      ok: true,
      implementer: 'claude',
      summary: 'ferdig',
      stderrTail: '',
    });
    vi.mocked(needsSecondaryReview).mockReturnValue(true);
    vi.mocked(secondaryReviewCode).mockResolvedValue({
      reviewer: 'codex',
      approved: false,
      findings: [{ severity: 'blocker', file: 'a.ts', summary: 'feil' }],
      raw: '',
    });

    const store = new TaskStore(config.stateDir);
    const state = await runTask({ config, store }, contract({ maxRetries: 0 }));

    expect(secondaryReviewCode).toHaveBeenCalled();
    expect(state.phase).toBe('failed');
    expect(state.attempts[0]?.failureReason).toContain('Sekundær kontroll avvist');
  });

  describe('scope-vakt', () => {
    const okImpl = { ok: true, implementer: 'claude' as const, summary: 'ferdig', stderrTail: '' };
    const violation = new ScopeViolationError('Diffen bryter oppgavens scope (1 brudd)', [
      { path: '.github/workflows/ci.yml', rule: 'hard_blocked', reason: 'alltid blokkert' },
    ]);

    it('sjekker diffen etter implementering, før gjennomgang', async () => {
      vi.mocked(implementTask).mockResolvedValue(okImpl);
      const store = new TaskStore(config.stateDir);
      const state = await runTask({ config, store }, contract());

      expect(state.phase).toBe('pr_created');
      expect(assertDiffWithinScope).toHaveBeenCalledTimes(1);
      const scopeOrder = vi.mocked(assertDiffWithinScope).mock.invocationCallOrder[0] ?? 0;
      const reviewOrder = vi.mocked(reviewCode).mock.invocationCallOrder[0] ?? 0;
      expect(scopeOrder).toBeLessThan(reviewOrder);
      const events = new AuditLog(config.auditDir, 'pipeline-test').readAll();
      expect(events.some((e) => e.type === 'scope_check_passed')).toBe(true);
    });

    it('brudd etter implementering: oppgaven feiler, ingen gjennomgang, ingen nye forsøk, ingen PR', async () => {
      vi.mocked(implementTask).mockResolvedValue(okImpl);
      vi.mocked(assertDiffWithinScope).mockRejectedValueOnce(violation);
      const store = new TaskStore(config.stateDir);
      const state = await runTask({ config, store }, contract({ maxRetries: 3 }));

      expect(state.phase).toBe('failed');
      expect(state.attempts).toHaveLength(1);
      expect(state.attempts[0]?.failureReason).toContain('Scope-vakt');
      expect(reviewCode).not.toHaveBeenCalled();
      expect(runVerify).not.toHaveBeenCalled();
      expect(createTaskPullRequest).not.toHaveBeenCalled();
      expect(removeWorktree).toHaveBeenCalledTimes(1);
      // S14: commitene lagres som bundle før grenen slettes.
      expect(createQuarantineBundle).toHaveBeenCalledTimes(1);
      expect(deleteLocalBranch).toHaveBeenCalledTimes(1);
      const bundleOrder = vi.mocked(createQuarantineBundle).mock.invocationCallOrder[0] ?? 0;
      const deleteOrder = vi.mocked(deleteLocalBranch).mock.invocationCallOrder[0] ?? 0;
      expect(bundleOrder).toBeLessThan(deleteOrder);
      expect(state.attempts[0]?.failureReason).toContain('lagret i karantene');

      const events = new AuditLog(config.auditDir, 'pipeline-test').readAll();
      const v = events.find((e) => e.type === 'scope_violation');
      expect(v?.stage).toBe('after_implementation');
      expect(v?.violations).toEqual([{ path: '.github/workflows/ci.yml', rule: 'hard_blocked' }]);
      expect(events.find((e) => e.type === 'quarantine_bundle')).toMatchObject({
        branch: 'agent/x-1',
        sha256: 'c'.repeat(64),
      });
    });

    it('S14: feiler bundelen, beholdes grenen og feilen auditeres', async () => {
      vi.mocked(implementTask).mockResolvedValue(okImpl);
      vi.mocked(assertDiffWithinScope).mockRejectedValueOnce(violation);
      vi.mocked(createQuarantineBundle).mockRejectedValueOnce(
        new QuarantineError('git bundle create feilet (exit 128): disk full')
      );
      const store = new TaskStore(config.stateDir);
      const state = await runTask({ config, store }, contract({ maxRetries: 3 }));

      expect(state.phase).toBe('failed');
      expect(deleteLocalBranch).not.toHaveBeenCalled();
      expect(state.attempts[0]?.failureReason).toContain('grenen agent/x-1 er beholdt');
      const events = new AuditLog(config.auditDir, 'pipeline-test').readAll();
      expect(events.find((e) => e.type === 'quarantine_bundle_failed')).toMatchObject({
        branch: 'agent/x-1',
      });
    });

    it('S14: en gren uten commits utover basen har ingenting å bevare og slettes', async () => {
      vi.mocked(implementTask).mockResolvedValue(okImpl);
      vi.mocked(assertDiffWithinScope).mockRejectedValueOnce(violation);
      vi.mocked(createQuarantineBundle).mockRejectedValueOnce(
        new QuarantineError('Grenen agent/x-1 har ingen commits utover basen.', true)
      );
      const store = new TaskStore(config.stateDir);
      await runTask({ config, store }, contract({ maxRetries: 3 }));

      expect(deleteLocalBranch).toHaveBeenCalledTimes(1);
      const events = new AuditLog(config.auditDir, 'pipeline-test').readAll();
      expect(events.some((e) => e.type === 'quarantine_bundle_skipped')).toBe(true);
    });

    it('sjekker hvert forsøk: brudd etter en korrigering stopper oppgaven', async () => {
      vi.mocked(implementTask).mockResolvedValue(okImpl);
      vi.mocked(reviewCode).mockResolvedValueOnce({
        reviewer: 'gemini',
        approved: false,
        findings: [{ severity: 'blocker', file: 'a/x.ts', summary: 'feil' }],
        raw: '',
      });
      vi.mocked(assertDiffWithinScope)
        .mockResolvedValueOnce({
          baseSha: 'a'.repeat(40),
          headSha: 'b'.repeat(40),
          files: ['a/x.ts'],
        })
        .mockRejectedValueOnce(violation);

      const store = new TaskStore(config.stateDir);
      const state = await runTask({ config, store }, contract({ maxRetries: 3 }));

      expect(assertDiffWithinScope).toHaveBeenCalledTimes(2);
      expect(state.attempts).toHaveLength(2);
      expect(state.phase).toBe('failed');
      expect(createTaskPullRequest).not.toHaveBeenCalled();
    });

    it('feil under git-inspeksjon behandles som brudd (fail closed)', async () => {
      vi.mocked(implementTask).mockResolvedValue(okImpl);
      vi.mocked(assertDiffWithinScope).mockRejectedValueOnce(
        new ScopeInspectionError('git diff feilet')
      );
      const store = new TaskStore(config.stateDir);
      const state = await runTask({ config, store }, contract());

      expect(state.phase).toBe('failed');
      expect(reviewCode).not.toHaveBeenCalled();
      expect(createTaskPullRequest).not.toHaveBeenCalled();
    });

    it('brudd oppdaget rett før push: oppgaven feiler i stedet for "completed"', async () => {
      vi.mocked(implementTask).mockResolvedValue(okImpl);
      vi.mocked(createTaskPullRequest).mockRejectedValueOnce(violation);
      const store = new TaskStore(config.stateDir);
      const state = await runTask({ config, store }, contract());

      expect(state.phase).toBe('failed');
      expect(state.prUrl).toBeNull();
      const events = new AuditLog(config.auditDir, 'pipeline-test').readAll();
      expect(events.find((e) => e.type === 'scope_violation')?.stage).toBe('before_push');
      expect(events.some((e) => e.type === 'pr_creation_skipped')).toBe(false);
    });
  });

  describe('P0-5 / P0-6: hemmelighetsport og uavhengig gjennomgang', () => {
    const claudeImpl = { ok: true, implementer: 'claude' as const, summary: 's', stderrTail: '' };
    const claudeReview = { reviewer: 'claude' as const, approved: true, findings: [], raw: '' };

    it('A1 / S9: major-funn og ingen sekundær reviewer gir failed og ingen PR', async () => {
      vi.mocked(implementTask).mockResolvedValue(claudeImpl);
      vi.mocked(reviewCode).mockResolvedValue({
        reviewer: 'gemini',
        approved: true,
        findings: [{ severity: 'major', file: 'a/x.ts', summary: 'auth bypass' }],
        raw: '',
      });
      vi.mocked(needsSecondaryReview).mockReturnValue(true);
      vi.mocked(secondaryReviewCode).mockResolvedValue(null);
      const store = new TaskStore(config.stateDir);
      const state = await runTask({ config, store }, contract({ maxRetries: 1 }));

      expect(state.phase).toBe('failed');
      expect(createTaskPullRequest).not.toHaveBeenCalled();
      expect(runVerify).not.toHaveBeenCalled();
      expect(state.attempts.at(-1)?.failureReason).toMatch(/\[major\] a\/x\.ts auth bypass/);
    });

    it('implementereren gjennomgikk egen endring og ingen sekundær er tilgjengelig: failed uten nye forsøk', async () => {
      vi.mocked(implementTask).mockResolvedValue(claudeImpl);
      vi.mocked(reviewCode).mockResolvedValue(claudeReview);
      vi.mocked(needsSecondaryReview).mockReturnValue(true);
      vi.mocked(secondaryReviewCode).mockResolvedValue(null);
      const store = new TaskStore(config.stateDir);
      const state = await runTask({ config, store }, contract({ maxRetries: 2 }));

      expect(state.phase).toBe('failed');
      expect(implementTask).toHaveBeenCalledTimes(1);
      expect(runVerify).not.toHaveBeenCalled();
      expect(createTaskPullRequest).not.toHaveBeenCalled();
      expect(deleteLocalBranch).toHaveBeenCalledWith(config, 'agent/x-1');
      expect(state.attempts.at(-1)?.failureReason).toMatch(/Ingen uavhengig gjennomgang/);
      const events = new AuditLog(config.auditDir, 'pipeline-test').readAll();
      expect(events.find((e) => e.type === 'independent_review_missing')).toMatchObject({
        implementer: 'claude',
        reviewer: 'claude',
      });
    });

    it('requireIndependentReview: false tillater PR, men auditeres', async () => {
      vi.mocked(implementTask).mockResolvedValue(claudeImpl);
      vi.mocked(reviewCode).mockResolvedValue(claudeReview);
      vi.mocked(needsSecondaryReview).mockReturnValue(true);
      vi.mocked(secondaryReviewCode).mockResolvedValue(null);
      const store = new TaskStore(config.stateDir);
      const state = await runTask({ config, store }, contract({ requireIndependentReview: false }));

      expect(state.phase).toBe('pr_created');
      const events = new AuditLog(config.auditDir, 'pipeline-test').readAll();
      expect(events.some((e) => e.type === 'independent_review_waived')).toBe(true);
    });

    it('sekundær gjennomgang fra en annen leverandør gjør gjennomgangen uavhengig', async () => {
      vi.mocked(implementTask).mockResolvedValue(claudeImpl);
      vi.mocked(reviewCode).mockResolvedValue(claudeReview);
      vi.mocked(needsSecondaryReview).mockReturnValue(true);
      vi.mocked(secondaryReviewCode).mockResolvedValue({
        reviewer: 'codex',
        approved: true,
        findings: [],
        raw: '',
      });
      const store = new TaskStore(config.stateDir);
      const state = await runTask({ config, store }, contract());

      expect(state.phase).toBe('pr_created');
      expect(vi.mocked(secondaryReviewCode).mock.calls[0]?.slice(4)).toEqual([
        'a'.repeat(40),
        'b'.repeat(40),
      ]);
    });

    it('hemmelighet i agentgrenen før gjennomgang: ingen diff sendes, failed, grenen i karantene', async () => {
      vi.mocked(implementTask).mockResolvedValue(claudeImpl);
      vi.mocked(assertBranchFreeOfSecrets).mockRejectedValueOnce(
        new SecretsDetectedError('Mulig hemmelighet funnet før gjennomgang.', 'before_review', [
          'npm-token',
        ])
      );
      const store = new TaskStore(config.stateDir);
      const state = await runTask({ config, store }, contract({ maxRetries: 2 }));

      expect(state.phase).toBe('failed');
      expect(reviewCode).not.toHaveBeenCalled();
      expect(secondaryReviewCode).not.toHaveBeenCalled();
      expect(implementTask).toHaveBeenCalledTimes(1);
      expect(createTaskPullRequest).not.toHaveBeenCalled();
      expect(removeWorktree).toHaveBeenCalled();
      expect(deleteLocalBranch).not.toHaveBeenCalled();
      expect(vi.mocked(assertBranchFreeOfSecrets).mock.calls[0]).toEqual([
        resolve(dir, 'wt-1'),
        'a'.repeat(40),
        'b'.repeat(40),
        'before_review',
      ]);
      expect(state.attempts.at(-1)?.failureReason).toMatch(/karantene/);
      const events = new AuditLog(config.auditDir, 'pipeline-test').readAll();
      expect(events.find((e) => e.type === 'secret_detected')).toMatchObject({
        stage: 'before_review',
        patterns: ['npm-token'],
        quarantinedBranch: 'agent/x-1',
      });
    });

    it('feil i hemmelighetsskanningen (git) stopper oppgaven fail closed', async () => {
      vi.mocked(implementTask).mockResolvedValue(claudeImpl);
      vi.mocked(assertBranchFreeOfSecrets).mockRejectedValueOnce(
        new ScopeInspectionError('git log -p for hemmelighetsskanning feilet')
      );
      const store = new TaskStore(config.stateDir);
      const state = await runTask({ config, store }, contract());

      expect(state.phase).toBe('failed');
      expect(reviewCode).not.toHaveBeenCalled();
      expect(deleteLocalBranch).toHaveBeenCalledWith(config, 'agent/x-1');
    });

    it('hemmelighet oppdaget i PR-steget: failed (ikke completed), grenen i karantene', async () => {
      vi.mocked(implementTask).mockResolvedValue(claudeImpl);
      vi.mocked(createTaskPullRequest).mockRejectedValueOnce(
        new SecretsDetectedError('Mulig hemmelighet funnet i PR-teksten.', 'pr_text', ['jwt'])
      );
      const store = new TaskStore(config.stateDir);
      const state = await runTask({ config, store }, contract());

      expect(state.phase).toBe('failed');
      expect(state.prUrl).toBeNull();
      expect(deleteLocalBranch).not.toHaveBeenCalled();
      const events = new AuditLog(config.auditDir, 'pipeline-test').readAll();
      expect(events.find((e) => e.type === 'secret_detected')).toMatchObject({
        stage: 'pr_text',
        patterns: ['jwt'],
      });
      expect(events.some((e) => e.type === 'pr_creation_skipped')).toBe(false);
    });
  });

  describe('låst base og git-integritet mellom forsøk', () => {
    it('forsøk 2 bruker base-commiten fra forsøk 1, ikke en ny fetch', async () => {
      vi.mocked(implementTask)
        .mockResolvedValueOnce({ ok: false, implementer: 'claude', summary: '', stderrTail: 'x' })
        .mockResolvedValueOnce({ ok: true, implementer: 'claude', summary: 'ok', stderrTail: '' });

      const store = new TaskStore(config.stateDir);
      const state = await runTask({ config, store }, contract({ maxRetries: 1 }));

      expect(state.phase).toBe('pr_created');
      const calls = vi.mocked(createWorktree).mock.calls;
      expect(calls).toHaveLength(2);
      expect(calls[0]?.[5]).toEqual({});
      expect(calls[1]?.[5]).toEqual({ baseSha: '1'.repeat(40) });
      expect(state.security).toEqual({ baseSha: '1'.repeat(40), gitConfigDigest: 'digest-1' });
      // Gjennomgangen får nøyaktig base og head som scope-vakten sjekket.
      expect(vi.mocked(reviewCode).mock.calls[0]?.slice(4)).toEqual([
        'a'.repeat(40),
        'b'.repeat(40),
      ]);
      expect(vi.mocked(createTaskPullRequest).mock.calls[0]?.[7]).toEqual({
        gitConfigDigest: 'digest-1',
      });
    });

    it('stopper når git-konfigurasjonen er endret før et nytt forsøk', async () => {
      vi.mocked(implementTask).mockResolvedValue({
        ok: false,
        implementer: 'claude',
        summary: '',
        stderrTail: 'feilet med vilje',
      });
      vi.mocked(assertGitConfigUnchanged)
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new GitIntegrityError('konfig endret'));

      const store = new TaskStore(config.stateDir);
      const state = await runTask({ config, store }, contract({ maxRetries: 2 }));

      expect(state.phase).toBe('failed');
      expect(createWorktree).toHaveBeenCalledTimes(1);
      expect(state.attempts.at(-1)?.failureReason).toMatch(/Git-integritet/);
      expect(createTaskPullRequest).not.toHaveBeenCalled();
    });

    it('git-integritetsfeil rett før push gir failed, ikke completed', async () => {
      vi.mocked(implementTask).mockResolvedValue({
        ok: true,
        implementer: 'claude',
        summary: 'ok',
        stderrTail: '',
      });
      vi.mocked(createTaskPullRequest).mockRejectedValueOnce(
        new GitIntegrityError('base finnes ikke i remote')
      );

      const store = new TaskStore(config.stateDir);
      const state = await runTask({ config, store }, contract({ maxRetries: 0 }));

      expect(state.phase).toBe('failed');
      expect(state.attempts.at(-1)?.failureReason).toMatch(/base finnes ikke/);
    });
  });

  describe('sandbox (P0-2) og orkestrator-commit', () => {
    const okImpl = { ok: true, implementer: 'claude' as const, summary: 'ok', stderrTail: '' };

    it('åpner sandboxen som standard, gir den til implementerer og verifisering, og lukker den', async () => {
      vi.mocked(implementTask).mockResolvedValue(okImpl);
      const store = new TaskStore(config.stateDir);
      const state = await runTask({ config, store }, contract());

      expect(state.phase).toBe('pr_created');
      expect(openRunner).toHaveBeenCalledWith(
        config,
        'pipeline-test',
        { unsafeHost: false },
        expect.anything()
      );
      // Alle modellroller kjører i samme runner: planlegger, implementerer og gjennomgang.
      expect(vi.mocked(planTask).mock.calls[0]?.[0].runner).toBe(fakeRunner);
      expect(vi.mocked(implementTask).mock.calls[0]?.[0].runner).toBe(fakeRunner);
      expect(vi.mocked(reviewCode).mock.calls[0]?.[0].runner).toBe(fakeRunner);
      expect(vi.mocked(runVerify).mock.calls[0]?.[3]).toBe(fakeRunner);
      expect(fakeRunner.close).toHaveBeenCalledTimes(1);
    });

    it('unsafeHost sendes til openRunner', async () => {
      vi.mocked(implementTask).mockResolvedValue(okImpl);
      const store = new TaskStore(config.stateDir);
      await runTask({ config, store }, contract(), { unsafeHost: true });
      expect(vi.mocked(openRunner).mock.calls[0]?.[2]).toEqual({ unsafeHost: true });
    });

    it('utilgjengelig sandbox stopper kjøringen før planlegging, uten lagret status', async () => {
      vi.mocked(openRunner).mockRejectedValueOnce(new SandboxUnavailableError('ingen docker'));
      const store = new TaskStore(config.stateDir);

      await expect(runTask({ config, store }, contract())).rejects.toBeInstanceOf(
        SandboxUnavailableError
      );
      expect(planTask).not.toHaveBeenCalled();
      expect(store.exists('pipeline-test')).toBe(false);
    });

    it('dry-run åpner sandboxen for planleggeren, implementerer aldri, og lukker den', async () => {
      const store = new TaskStore(config.stateDir);
      await runTask({ config, store }, contract(), { dryRun: true });
      expect(openRunner).toHaveBeenCalledTimes(1);
      expect(vi.mocked(planTask).mock.calls[0]?.[0].runner).toBe(fakeRunner);
      expect(implementTask).not.toHaveBeenCalled();
      expect(fakeRunner.close).toHaveBeenCalledTimes(1);
    });

    it('sandboxen lukkes også når oppgaven feiler', async () => {
      vi.mocked(implementTask).mockResolvedValue({ ...okImpl, ok: false, stderrTail: 'feil' });
      const store = new TaskStore(config.stateDir);
      const state = await runTask({ config, store }, contract({ maxRetries: 0 }));
      expect(state.phase).toBe('failed');
      expect(fakeRunner.close).toHaveBeenCalledTimes(1);
    });

    it('orkestratoren committer etter konfigsjekken og før scope-vakten', async () => {
      vi.mocked(implementTask).mockResolvedValue(okImpl);
      const store = new TaskStore(config.stateDir);
      await runTask({ config, store }, contract());

      expect(commitImplementation).toHaveBeenCalledWith(
        config,
        expect.objectContaining({ id: 'pipeline-test' }),
        expect.objectContaining({ branch: 'agent/x-1' }),
        1,
        'claude'
      );
      const commitOrder = vi.mocked(commitImplementation).mock.invocationCallOrder[0] ?? 0;
      const scopeOrder = vi.mocked(assertDiffWithinScope).mock.invocationCallOrder[0] ?? 0;
      const configOrders = vi.mocked(assertGitConfigUnchanged).mock.invocationCallOrder;
      expect(configOrders.some((o) => o < commitOrder)).toBe(true);
      expect(commitOrder).toBeLessThan(scopeOrder);
      const events = new AuditLog(config.auditDir, 'pipeline-test').readAll();
      expect(events.find((e) => e.type === 'implementation_committed')).toMatchObject({
        attempt: 1,
        committed: true,
      });
    });

    it('endret git-konfig etter implementering stopper før commit', async () => {
      vi.mocked(implementTask).mockResolvedValue(okImpl);
      vi.mocked(assertGitConfigUnchanged)
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new GitIntegrityError('filter.x.clean lagt til'));
      const store = new TaskStore(config.stateDir);
      const state = await runTask({ config, store }, contract({ maxRetries: 2 }));

      expect(state.phase).toBe('failed');
      expect(commitImplementation).not.toHaveBeenCalled();
      expect(reviewCode).not.toHaveBeenCalled();
      expect(createWorktree).toHaveBeenCalledTimes(1);
      const events = new AuditLog(config.auditDir, 'pipeline-test').readAll();
      expect(events.find((e) => e.type === 'scope_violation')).toMatchObject({
        stage: 'after_implementation',
      });
    });

    it('feil i orkestratorens commit stopper oppgaven uten gjennomgang', async () => {
      vi.mocked(implementTask).mockResolvedValue(okImpl);
      vi.mocked(commitImplementation).mockRejectedValueOnce(
        new GitIntegrityError('git commit feilet')
      );
      const store = new TaskStore(config.stateDir);
      const state = await runTask({ config, store }, contract({ maxRetries: 2 }));

      expect(state.phase).toBe('failed');
      expect(reviewCode).not.toHaveBeenCalled();
      expect(state.attempts.at(-1)?.failureReason).toMatch(/git commit feilet/);
    });
  });
});
