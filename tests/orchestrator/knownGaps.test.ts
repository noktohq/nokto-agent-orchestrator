/**
 * Kjente hull i pipelinen fra revisjonen (desember 2026), skrevet som tester av ØNSKET
 * atferd. `it.fails` forventes å feile i dag; når et hull lukkes, flytt testen til
 * pipeline.test.ts. Probe-ID (A1–A6), funn-ID og veikart-ID står i testnavnet.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrchestratorConfig } from '../../src/config.js';
import type { TaskContract, TaskState } from '../../src/types.js';

vi.mock('../../src/orchestrator/planner.js', () => ({ planTask: vi.fn() }));
vi.mock('../../src/orchestrator/validator.js', () => ({ validatePlan: vi.fn() }));
vi.mock('../../src/orchestrator/worktree.js', () => ({
  createWorktree: vi.fn(),
  removeWorktree: vi.fn(),
  deleteLocalBranch: vi.fn(),
}));
vi.mock('../../src/orchestrator/implementer.js', () => ({ implementTask: vi.fn() }));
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
const { createWorktree, removeWorktree, deleteLocalBranch } =
  await import('../../src/orchestrator/worktree.js');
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
const { runTask, resumeTask } = await import('../../src/orchestrator/pipeline.js');
const { TaskStore } = await import('../../src/orchestrator/taskStore.js');

const TASK_ID = 'known-gap';
const plan = { summary: 'plan', steps: [], risks: [], filesExpectedToChange: ['a/x.ts'] };
const okReview = { reviewer: 'gemini' as const, approved: true, findings: [], raw: '' };

function contract(maxRetries: number): TaskContract {
  return {
    id: TASK_ID,
    title: 'Kjent hull',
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
    },
    git: { baseBranch: 'main', branchPrefix: 'agent/' },
    metadata: { labels: [] },
  };
}

/** Status slik en kjøring som krasjet under verifisering etterlater den. */
function crashedDuringVerify(c: TaskContract, oldWorktree: string): TaskState {
  return {
    contract: c,
    phase: 'verifying',
    createdAt: 'x',
    updatedAt: 'x',
    attempts: [
      {
        attempt: 1,
        startedAt: 'x',
        finishedAt: null,
        worktreePath: oldWorktree,
        branchName: `agent/${TASK_ID}-1`,
        plan,
        planValidation: { approved: true, reasons: [] },
        review: okReview,
        secondaryReview: null,
        verify: null,
        failureReason: null,
      },
    ],
    prUrl: null,
    cancelled: false,
    dryRun: false,
    security: { baseSha: 'c'.repeat(40), gitConfigDigest: 'd' },
  };
}

/** Runner-stub: pipelinen sender den videre til implementerer og verifisering. */
const fakeRunner = {
  kind: 'docker' as const,
  agentBin: vi.fn(),
  availableAgents: vi.fn(),
  exec: vi.fn(),
  close: vi.fn(),
};

describe('kjente hull i pipelinen', () => {
  let dir: string;
  let config: OrchestratorConfig;

  beforeEach(() => {
    dir = mkdtempSync(resolve(tmpdir(), 'nokto-known-gaps-'));
    config = {
      repoRoot: dir,
      stateDir: resolve(dir, 'state'),
      auditDir: resolve(dir, 'audit'),
      worktreeDir: resolve(dir, 'wts'),
      claudeBin: 'claude',
      claudeModel: undefined,
      claudeMaxBudgetUsd: undefined,
      claudeTimeoutSec: 900,
      codexBin: 'codex',
      codexModel: undefined,
      codexSandbox: 'workspace-write',
      codexTimeoutSec: 1800,
      geminiApiKey: undefined,
      geminiModel: 'g',
      geminiTimeoutSec: 600,
      githubToken: undefined,
      githubApiBase: 'https://api.github.com',
      githubOwner: undefined,
      githubRepo: undefined,
    };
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
    vi.mocked(commitImplementation).mockResolvedValue({ committed: true, headSha: 'b'.repeat(40) });
    vi.mocked(planTask).mockResolvedValue(plan);
    vi.mocked(validatePlan).mockResolvedValue({ approved: true, reasons: [] });
    let n = 0;
    vi.mocked(createWorktree).mockImplementation(async () => {
      n += 1;
      return { path: resolve(dir, `wt-${n}`), branch: `agent/x-${n}`, baseSha: `${n}`.repeat(40) };
    });
    vi.mocked(gitConfigDigest).mockResolvedValue('d');
    vi.mocked(assertGitConfigUnchanged).mockResolvedValue(undefined);
    vi.mocked(removeWorktree).mockResolvedValue(undefined);
    vi.mocked(deleteLocalBranch).mockResolvedValue(undefined);
    vi.mocked(runVerify).mockResolvedValue({ passed: true, commands: [] });
    vi.mocked(assertBranchFreeOfSecrets).mockResolvedValue(undefined);
    vi.mocked(assertDiffWithinScope).mockResolvedValue({
      baseSha: 'a'.repeat(40),
      headSha: 'b'.repeat(40),
      files: ['a/x.ts'],
    });
    vi.mocked(implementTask).mockResolvedValue({
      ok: true,
      implementer: 'claude',
      summary: 's',
      stderrTail: '',
    });
    vi.mocked(reviewCode).mockResolvedValue(okReview);
    vi.mocked(needsSecondaryReview).mockReturnValue(false);
    vi.mocked(createTaskPullRequest).mockResolvedValue({ number: 1, url: 'u', htmlUrl: 'h' });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it.fails(
    'A3 / F5 / P1-3: krasj i revieweren bruker ikke opp et implementeringsforsøk',
    async () => {
      vi.mocked(reviewCode).mockRejectedValueOnce(new Error('reviewer krasjet'));
      const store = new TaskStore(config.stateDir);
      await runTask({ config, store }, contract(1));
      expect(implementTask).toHaveBeenCalledTimes(1);
    }
  );

  it.fails(
    'A4 / F6 / P1-3: resume etter krasj i eneste forsøk fortsetter fra lagret steg',
    async () => {
      const store = new TaskStore(config.stateDir);
      store.save(crashedDuringVerify(contract(0), resolve(dir, 'wt-old')));
      const state = await resumeTask({ config, store }, TASK_ID);
      expect(state.phase).not.toBe('failed');
    }
  );

  it.fails('A5 / F6 / P1-3: resume rydder worktreet fra det avbrutte forsøket', async () => {
    const store = new TaskStore(config.stateDir);
    const oldWorktree = resolve(dir, 'wt-old');
    store.save(crashedDuringVerify(contract(1), oldWorktree));
    await resumeTask({ config, store }, TASK_ID);
    const removed = vi.mocked(removeWorktree).mock.calls.map((call) => call[1].path);
    expect(removed).toContain(oldWorktree);
  });

  it.fails('A6 / F7 / P1-3: cancel stopper en implementerer som kjører', async () => {
    const store = new TaskStore(config.stateDir);
    let ranToCompletion = false;
    vi.mocked(implementTask).mockImplementation(async () => {
      const st = store.load(TASK_ID);
      st.cancelled = true;
      store.save(st);
      await new Promise((r) => setTimeout(r, 20));
      ranToCompletion = true;
      return { ok: true, implementer: 'claude', summary: 's', stderrTail: '' };
    });
    const state = await runTask({ config, store }, contract(1));
    expect(state.phase).toBe('cancelled');
    expect(ranToCompletion).toBe(false);
  });
});
