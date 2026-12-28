import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeConfig } from '../helpers/config.js';
import type { ProviderRequest, ProviderResponse } from '../../src/providers/provider.js';
import type { Runner } from '../../src/sandbox/runner.js';
import type { TaskContract } from '../../src/types.js';

const runs: Record<
  string,
  ReturnType<typeof vi.fn<(r: ProviderRequest) => Promise<ProviderResponse>>>
> = {
  claude: vi.fn(),
  codex: vi.fn(),
};
vi.mock('../../src/providers/registry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/providers/registry.js')>()),
  getProvider: (name: 'claude' | 'codex') => ({ name, canWrite: true, run: runs[name] }),
}));

const { assertImplementerUsable, implementTask, NoImplementerAvailableError } =
  await import('../../src/orchestrator/implementer.js');
const { emptyResponse, ProviderUnavailableError } = await import('../../src/providers/provider.js');

function contract(allowedImplementers: TaskContract['constraints']['allowedImplementers']) {
  return {
    id: 'impl-test',
    title: 'x',
    goal: 'mål',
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
      allowedImplementers,
      reviewers: ['claude', 'gemini'],
      secondaryReviewers: ['codex', 'gemini'],
      requireIndependentReview: true,
    },
    git: { baseBranch: 'main', branchPrefix: 'agent/' },
    metadata: { labels: [] },
  } satisfies TaskContract;
}

function runner(agents: Array<'claude' | 'codex'>, codexBlocked?: string): Runner {
  return {
    kind: 'docker',
    agentBin: (cli) => cli,
    availableAgents: () => Promise.resolve(new Set(agents)),
    ...(codexBlocked !== undefined
      ? { writeBlocker: (cli) => Promise.resolve(cli === 'codex' ? codexBlocked : null) }
      : {}),
    exec: () => Promise.reject(new Error('ikke brukt')),
    close: () => Promise.resolve(),
  };
}

const plan = {
  summary: 'plan',
  steps: [{ order: 1, description: 'gjør x', files: ['a/x.ts'] }],
  risks: [],
  filesExpectedToChange: ['a/x.ts'],
};

afterEach(() => {
  runs.claude?.mockReset();
  runs.codex?.mockReset();
});

describe('implementTask', () => {
  it('bruker første tilgjengelige implementerer, med prompt og tilbakemelding på stdin', async () => {
    runs.claude?.mockResolvedValue(emptyResponse('claude', { ok: true, text: 'ferdig' }));
    const out = await implementTask(
      { config: fakeConfig(), runner: runner(['claude', 'codex']), taskId: 't' },
      contract(['claude', 'codex']),
      plan,
      '/wt',
      'rett testen'
    );
    expect(out).toMatchObject({ ok: true, implementer: 'claude', summary: 'ferdig' });
    const req = runs.claude?.mock.calls[0]?.[0];
    expect(req).toMatchObject({ role: 'implement', cwd: '/wt' });
    expect(req?.prompt).toContain('NYTT FORSØK');
    expect(req?.prompt).toContain('rett testen');
    expect(runs.codex).not.toHaveBeenCalled();
  });

  it('hopper over implementerere som ikke finnes i runneren', async () => {
    runs.codex?.mockResolvedValue(emptyResponse('codex', { ok: true }));
    const out = await implementTask(
      { config: fakeConfig(), runner: runner(['codex']), taskId: 't' },
      contract(['claude', 'codex']),
      plan,
      '/wt'
    );
    expect(out.implementer).toBe('codex');
    expect(runs.claude).not.toHaveBeenCalled();
  });

  it('F3: en implementerer som ikke kan startes, gir plass til neste, og auditeres', async () => {
    runs.claude?.mockResolvedValue(
      emptyResponse('claude', { unavailable: true, errorTail: 'spawn claude ENOENT' })
    );
    runs.codex?.mockResolvedValue(emptyResponse('codex', { ok: true }));
    const audit = { record: vi.fn() };
    const out = await implementTask(
      {
        config: fakeConfig(),
        runner: runner(['claude', 'codex']),
        taskId: 't',
        audit: audit as never,
      },
      contract(['claude', 'codex']),
      plan,
      '/wt'
    );
    expect(out.implementer).toBe('codex');
    expect(audit.record).toHaveBeenCalledWith(
      'implementer_unavailable',
      't',
      expect.objectContaining({ implementer: 'claude' })
    );
  });

  it('et vanlig mislykket kall er et mislykket forsøk, ikke et bytte av leverandør', async () => {
    runs.claude?.mockResolvedValue(emptyResponse('claude', { errorTail: 'tester feilet' }));
    const out = await implementTask(
      { config: fakeConfig(), runner: runner(['claude', 'codex']), taskId: 't' },
      contract(['claude', 'codex']),
      plan,
      '/wt'
    );
    expect(out).toMatchObject({ ok: false, implementer: 'claude', stderrTail: 'tester feilet' });
    expect(runs.codex).not.toHaveBeenCalled();
  });

  it('ingen brukbar implementerer gir NoImplementerAvailableError (provider_unavailable)', async () => {
    runs.claude?.mockResolvedValue(emptyResponse('claude', { unavailable: true, errorTail: 'x' }));
    const err = await implementTask(
      { config: fakeConfig(), runner: runner(['claude']), taskId: 't' },
      contract(['claude', 'codex']),
      plan,
      '/wt'
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NoImplementerAvailableError);
    expect(err).toBeInstanceOf(ProviderUnavailableError);
    expect((err as Error).message).toMatch(/sandbox-imaget/);
  });

  it('Codex som ikke kan skrive i sandboxen, hoppes over uten modellkall og auditeres', async () => {
    runs.claude?.mockResolvedValue(emptyResponse('claude', { ok: true }));
    const audit = { record: vi.fn() };
    const out = await implementTask(
      {
        config: fakeConfig(),
        runner: runner(['claude', 'codex'], 'bwrap: No permissions'),
        taskId: 't',
        audit: audit as never,
      },
      contract(['codex', 'claude']),
      plan,
      '/wt'
    );
    expect(out.implementer).toBe('claude');
    expect(runs.codex).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith('implementer_unavailable', 't', {
      implementer: 'codex',
      reason: 'bwrap: No permissions',
    });
  });

  it('assertImplementerUsable stopper med årsaken når bare en blokkert Codex er tillatt', async () => {
    const ctx = {
      config: fakeConfig(),
      runner: runner(['claude', 'codex'], 'bwrap: No permissions'),
      taskId: 't',
    };
    const err = await assertImplementerUsable(ctx, contract(['codex'])).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NoImplementerAvailableError);
    expect((err as Error).message).toMatch(/codex: bwrap: No permissions/);
    await expect(assertImplementerUsable(ctx, contract(['codex', 'claude']))).resolves.toBe(
      'claude'
    );
    expect(runs.codex).not.toHaveBeenCalled();
    expect(runs.claude).not.toHaveBeenCalled();
  });

  it('en CLI uten nøkkel i sandboxen er ikke tilgjengelig, og årsaken auditeres', async () => {
    runs.claude?.mockResolvedValue(emptyResponse('claude', { ok: true }));
    const audit = { record: vi.fn() };
    const noCodexKey: Runner = {
      ...runner(['claude', 'codex']),
      credentialBlocker: (cli) => (cli === 'codex' ? 'Ingen nøkkel for codex' : null),
    };
    const out = await implementTask(
      { config: fakeConfig(), runner: noCodexKey, taskId: 't', audit: audit as never },
      contract(['codex', 'claude']),
      plan,
      '/wt'
    );
    expect(out.implementer).toBe('claude');
    expect(runs.codex).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith('implementer_unavailable', 't', {
      implementer: 'codex',
      reason: 'Ingen nøkkel for codex',
    });
  });

  it('krever en runner', async () => {
    await expect(
      implementTask({ config: fakeConfig(), taskId: 't' }, contract(['claude']), plan, '/wt')
    ).rejects.toThrow(/runner/);
  });
});
