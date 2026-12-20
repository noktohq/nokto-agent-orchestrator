import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeConfig } from '../helpers/config.js';
import type { Runner } from '../../src/sandbox/runner.js';
import type { ProviderInvocationResult, ReviewResult, TaskContract } from '../../src/types.js';
import type { ProviderRequest, ProviderResponse } from '../../src/providers/provider.js';

const runCommandMock =
  vi.fn<(argv: readonly string[], opts: unknown) => Promise<ProviderInvocationResult>>();
vi.mock('../../src/providers/exec.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/providers/exec.js')>()),
  runCommand: (argv: readonly string[], opts: unknown) => runCommandMock(argv, opts),
}));

const providerRun = vi.fn<(req: ProviderRequest) => Promise<ProviderResponse>>();
vi.mock('../../src/providers/registry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/providers/registry.js')>()),
  getProvider: (name: string) => ({ name, canWrite: false, run: providerRun }),
}));

const { needsSecondaryReview, secondaryReviewCode } =
  await import('../../src/orchestrator/secondaryReviewer.js');
const { emptyResponse } = await import('../../src/providers/provider.js');

function contract(reviewers: TaskContract['constraints']['reviewers'] = ['claude', 'gemini']) {
  return {
    id: 'secondary-test',
    title: 'x',
    goal: 'x',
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
      maxRetries: 0,
      timeoutMinutes: 10,
      allowedImplementers: ['claude', 'codex'],
      reviewers,
      secondaryReviewers: ['codex', 'gemini'],
      requireIndependentReview: true,
    },
    git: { baseBranch: 'main', branchPrefix: 'agent/' },
    metadata: { labels: [] },
  } satisfies TaskContract;
}

function review(findings: ReviewResult['findings']): ReviewResult {
  return { reviewer: 'claude', approved: true, findings, raw: '' };
}

function runner(agents: Array<'claude' | 'codex'>): Runner {
  return {
    kind: 'docker',
    agentBin: (cli) => cli,
    availableAgents: () => Promise.resolve(new Set(agents)),
    exec: () => Promise.reject(new Error('ikke brukt')),
    close: () => Promise.resolve(),
  };
}

const plan = { summary: 'plan', steps: [], risks: [], filesExpectedToChange: ['a/x.ts'] };

afterEach(() => {
  runCommandMock.mockReset();
  providerRun.mockReset();
});

describe('needsSecondaryReview', () => {
  it('trigges når implementereren også står blant primærgjennomgåerne', () => {
    expect(needsSecondaryReview(contract(), 'claude', review([]))).toBe(true);
  });

  it('trigges når primærgjennomgangen fant et "major"-funn', () => {
    expect(
      needsSecondaryReview(
        contract(),
        'codex',
        review([{ severity: 'major', file: null, summary: 'x' }])
      )
    ).toBe(true);
  });

  it('trigges IKKE når implementereren ikke er primærgjennomgåer og ingen major-funn finnes', () => {
    expect(
      needsSecondaryReview(
        contract(),
        'codex',
        review([{ severity: 'minor', file: null, summary: 'x' }])
      )
    ).toBe(false);
    expect(needsSecondaryReview(contract(), 'codex', review([]))).toBe(false);
  });

  it('regelen følger kontrakten, ikke leverandørnavnet', () => {
    // Claude implementerte, men står ikke blant primærgjennomgåerne: Gemini gjennomgikk.
    expect(needsSecondaryReview(contract(['gemini']), 'claude', review([]))).toBe(false);
    expect(needsSecondaryReview(contract(['claude', 'gemini']), 'claude', review([]))).toBe(true);
  });
});

describe('secondaryReviewCode — leverandørvalg', () => {
  it('returnerer null (aldri en falsk godkjenning) når ingen sekundær leverandør er tilgjengelig', async () => {
    const result = await secondaryReviewCode(
      { config: fakeConfig(), runner: runner(['claude']), taskId: 't' },
      contract(),
      plan,
      '/repo/.worktrees/x'
    );
    expect(result).toBeNull();
    expect(providerRun).not.toHaveBeenCalled();
  });

  it('bruker første tilgjengelige sekundære leverandør, skrivebeskyttet i worktreet', async () => {
    runCommandMock.mockResolvedValue({
      ok: true,
      exitCode: 0,
      stdout: 'diff --git a/a/x.ts b/a/x.ts\n+x\n',
      stderr: '',
      timedOut: false,
      durationMs: 1,
    });
    providerRun.mockResolvedValue(
      emptyResponse('codex', { ok: true, text: '{"approved":true,"findings":[]}' })
    );
    const result = await secondaryReviewCode(
      { config: fakeConfig(), runner: runner(['claude', 'codex']), taskId: 't' },
      contract(),
      plan,
      '/repo/.worktrees/x',
      'b'.repeat(40),
      'c'.repeat(40)
    );
    expect(result).toMatchObject({ reviewer: 'codex', approved: true });
    const req = providerRun.mock.calls[0]?.[0];
    expect(req).toMatchObject({ role: 'secondary_review', cwd: '/repo/.worktrees/x' });
    expect(req?.jsonSchema).toBeDefined();
  });
});
