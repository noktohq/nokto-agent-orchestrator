import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { fakeConfig } from '../helpers/config.js';
import type { ProviderRequest, ProviderResponse } from '../../src/providers/provider.js';

const runMock = vi.fn<(req: ProviderRequest) => Promise<ProviderResponse>>();

vi.mock('../../src/providers/registry.js', () => ({
  getProvider: (name: string) => ({ name, canWrite: name !== 'gemini', run: runMock }),
}));

const {
  BudgetExceededError,
  callProvider,
  callStructured,
  DeadlineExceededError,
  emptyUsage,
  RunBudgetExceededError,
  TaskCancelledError,
  TaskRun,
} = await import('../../src/orchestrator/modelCall.js');
const { emptyResponse, ProviderCallError, ProviderUnavailableError, StructuredOutputError } =
  await import('../../src/providers/provider.js');

const runs: InstanceType<typeof TaskRun>[] = [];
function taskRun(opts: Partial<ConstructorParameters<typeof TaskRun>[0]> = {}) {
  const run = new TaskRun({
    taskId: 't',
    timeoutMinutes: 10,
    usage: emptyUsage(),
    isCancelled: () => false,
    cancelPollMs: 10,
    stopGraceMs: 50,
    ...opts,
  });
  runs.push(run);
  return run;
}

afterEach(() => {
  runMock.mockReset();
  for (const r of runs.splice(0)) r.close();
});

describe('TaskRun', () => {
  it('kansellering fra disk avbryter signalet og kallet som kjører', async () => {
    let cancelled = false;
    const run = taskRun({ isCancelled: () => cancelled });
    const never = new Promise<string>(() => undefined);
    const guarded = run.guard(never);
    cancelled = true;
    await expect(guarded).rejects.toBeInstanceOf(TaskCancelledError);
    expect(run.signal.aborted).toBe(true);
  });

  it('fristen avbryter og gir DeadlineExceededError', async () => {
    const run = taskRun({ timeoutMinutes: 0.0005 }); // 30 ms
    await expect(run.guard(new Promise(() => undefined))).rejects.toBeInstanceOf(
      DeadlineExceededError
    );
    expect(() => run.checkStopped()).toThrow(DeadlineExceededError);
  });

  it('P1-2: samlet kjøretid gjelder på tvers av kjøringer og er endelig', () => {
    const now = 1_000_000;
    const left = (priorActiveMs: number) =>
      taskRun({ timeoutMinutes: 10, maxTotalMinutes: 15, priorActiveMs, now: () => now });

    const first = left(0);
    expect(first.remainingMs()).toBe(10 * 60_000);
    const second = left(10 * 60_000);
    expect(second.remainingMs()).toBe(5 * 60_000);
    const spent = left(15 * 60_000);
    expect(spent.remainingMs()).toBe(0);
    expect(() => spent.checkStopped()).toThrow(BudgetExceededError);
    expect(() => spent.checkStopped()).toThrow(/15 min/);
  });

  it('P1-2: når samlet kjøretid er kortere enn fristen, stopper den kallet som kjører', async () => {
    // Klokken står stille: en timer kan gå av før Date.now() har nådd fristen. Tiden skal likevel
    // regnes som brukt opp.
    const run = taskRun({
      timeoutMinutes: 10,
      maxTotalMinutes: 1,
      priorActiveMs: 59_970,
      now: () => 0,
    });
    await expect(run.guard(new Promise(() => undefined))).rejects.toBeInstanceOf(
      BudgetExceededError
    );
    expect(run.activeMs()).toBeGreaterThanOrEqual(60_000);
  });

  it('budsjettet stopper check(), men ikke checkStopped()', () => {
    const usage = { ...emptyUsage(), costUsd: 1 };
    const run = taskRun({ maxCostUsd: 1, usage });
    expect(run.remainingBudgetUsd()).toBe(0);
    expect(() => run.check()).toThrow(BudgetExceededError);
    expect(() => run.checkStopped()).not.toThrow();
  });

  it('v2.1.0: kjøringens tak regnes fra kostnaden da kjøringen startet', () => {
    const usage = { ...emptyUsage(), costUsd: 3 };
    const run = taskRun({ maxRunCostUsd: 1, usage });
    expect(run.runCostUsd()).toBe(0);
    expect(run.remainingBudgetUsd()).toBe(1);
    expect(() => run.check()).not.toThrow();
    run.recordUsage(emptyResponse('claude', { costUsd: 1 }));
    expect(run.runCostUsd()).toBeCloseTo(1);
    expect(run.remainingBudgetUsd()).toBe(0);
    expect(() => run.check()).toThrow(RunBudgetExceededError);
    // Taket stopper nye kall, ikke arbeid uten modell (verifisering, push).
    expect(() => run.checkStopped()).not.toThrow();
  });

  it('v2.1.0: det minste av oppgavens budsjett og kjøringens tak gjelder', () => {
    const usage = () => ({ ...emptyUsage(), costUsd: 1 });
    expect(
      taskRun({ maxCostUsd: 2, maxRunCostUsd: 5, usage: usage() }).remainingBudgetUsd()
    ).toBeCloseTo(1);
    expect(
      taskRun({ maxCostUsd: 9, maxRunCostUsd: 0.5, usage: usage() }).remainingBudgetUsd()
    ).toBeCloseTo(0.5);
    // Er begge brukt opp, er oppgavens eget budsjett avgjørende: den er endelig.
    const both = taskRun({ maxCostUsd: 2, maxRunCostUsd: 1, usage: usage() });
    both.recordUsage(emptyResponse('claude', { costUsd: 1 }));
    expect(() => both.check()).toThrow(BudgetExceededError);
  });

  it('registrerer bruk og kall uten pris', () => {
    const onUsage = vi.fn();
    const run = taskRun({ onUsage });
    run.recordUsage(emptyResponse('claude', { costUsd: 0.25, inputTokens: 10, outputTokens: 2 }));
    run.recordUsage(emptyResponse('codex', { inputTokens: 5 }));
    expect(run.usage).toEqual({
      costUsd: 0.25,
      calls: 2,
      unpricedCalls: 1,
      inputTokens: 15,
      outputTokens: 2,
    });
    expect(onUsage).toHaveBeenCalledTimes(2);
  });

  it('P1-2: beregnet kostnad for et stoppet kall regnes med, men er ikke hele kostnaden', () => {
    const run = taskRun();
    const estimated = { costUsd: 0.5, costEstimated: true };
    run.recordUsage(emptyResponse('codex', { ...estimated, ok: true }));
    expect(run.usage).toMatchObject({ costUsd: 0.5, calls: 1, unpricedCalls: 0 });
    run.recordUsage(emptyResponse('codex', { ...estimated, timedOut: true }));
    expect(run.usage).toMatchObject({ costUsd: 1, calls: 2, unpricedCalls: 1 });
    // Claude oppgir selv kostnaden: den er fullstendig også når kallet ble stoppet.
    run.recordUsage(emptyResponse('claude', { costUsd: 0.25, aborted: true }));
    expect(run.usage).toMatchObject({ costUsd: 1.25, calls: 3, unpricedCalls: 1 });
  });
});

describe('stoppede kall (P1-2)', () => {
  const req = { role: 'plan' as const, prompt: 'p', cwd: '/repo' };

  it('et kall som ikke svarer etter kansellering, telles og auditeres med ukjent kostnad', async () => {
    let cancelled = false;
    runMock.mockImplementation(() => {
      cancelled = true;
      return new Promise(() => undefined);
    });
    const onUsage = vi.fn();
    const agentVersion = vi.fn(async () => '1.0.0');
    const audit = { record: vi.fn() };
    const run = taskRun({ isCancelled: () => cancelled, maxCostUsd: 3, onUsage });
    const runner = { kind: 'docker' as const, agentVersion };
    await expect(
      callProvider(
        {
          config: fakeConfig(),
          taskId: 't',
          run,
          runner: runner as never,
          audit: audit as never,
        },
        'claude',
        req
      )
    ).rejects.toBeInstanceOf(TaskCancelledError);
    expect(run.usage).toMatchObject({ costUsd: 0, calls: 1, unpricedCalls: 1 });
    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledWith(
      'provider_call',
      't',
      expect.objectContaining({ ok: false, aborted: true, costUsd: null, maxBudgetUsd: 3 })
    );
    // Ingen ny probe etter et stopp.
    expect(agentVersion).not.toHaveBeenCalled();
  });

  it('bruken kallet rapporterer når det stoppes ved fristen, blir med', async () => {
    runMock.mockImplementation(
      (r) =>
        new Promise((done) => {
          r.signal?.addEventListener('abort', () =>
            setTimeout(
              () => done(emptyResponse('claude', { aborted: true, costUsd: 0.4, inputTokens: 9 })),
              5
            )
          );
        })
    );
    const run = taskRun({ timeoutMinutes: 0.0005, stopGraceMs: 2_000 }); // 30 ms
    await expect(
      callProvider({ config: fakeConfig(), taskId: 't', run }, 'claude', req)
    ).rejects.toBeInstanceOf(DeadlineExceededError);
    expect(run.usage).toMatchObject({ costUsd: 0.4, calls: 1, unpricedCalls: 0, inputTokens: 9 });
  });

  it('en feil fra leverandøren før et stopp kastes som før', async () => {
    runMock.mockRejectedValue(new Error('krasj i adapteren'));
    const run = taskRun();
    await expect(
      callProvider({ config: fakeConfig(), taskId: 't', run }, 'claude', req)
    ).rejects.toThrow('krasj i adapteren');
  });
});

describe('callProvider', () => {
  it('gir kallet høyst gjenstående tid og budsjett, og auditerer provider_call', async () => {
    runMock.mockResolvedValue(emptyResponse('claude', { ok: true, costUsd: 0.1, model: 'm' }));
    const usage = { ...emptyUsage(), costUsd: 0.7 };
    const run = taskRun({ timeoutMinutes: 1, maxCostUsd: 1, usage });
    const audit = { record: vi.fn() };
    await callProvider(
      {
        config: fakeConfig({ claudeTimeoutSec: 900, claudeMaxBudgetUsd: 5 }),
        taskId: 't',
        run,
        audit: audit as never,
      },
      'claude',
      { role: 'plan', prompt: 'p', cwd: '/repo' }
    );
    const req = runMock.mock.calls[0]?.[0];
    expect(req?.timeoutMs).toBeLessThanOrEqual(60_000);
    expect(req?.maxBudgetUsd).toBeCloseTo(0.3);
    expect(req?.signal).toBe(run.signal);
    expect(run.usage.costUsd).toBeCloseTo(0.8);
    expect(audit.record).toHaveBeenCalledWith(
      'provider_call',
      't',
      expect.objectContaining({ role: 'plan', provider: 'claude', model: 'm', costUsd: 0.1 })
    );
  });

  it('P1-4: provider_call har CLI-versjonen fra runneren; Gemini har ingen CLI', async () => {
    const audit = { record: vi.fn() };
    const agentVersion = vi.fn(async (cli: string) =>
      cli === 'codex' ? 'codex-cli 0.179.0' : null
    );
    const runner = {
      kind: 'docker' as const,
      agentBin: vi.fn(),
      availableAgents: vi.fn(),
      agentVersion,
      exec: vi.fn(),
      close: vi.fn(),
    };
    runMock.mockResolvedValue(emptyResponse('codex', { ok: true, model: 'm' }));
    await callProvider(
      { config: fakeConfig(), taskId: 't', runner, audit: audit as never },
      'codex',
      { role: 'review', prompt: 'p', cwd: '/wt' }
    );
    runMock.mockResolvedValue(emptyResponse('gemini', { ok: true, model: 'g' }));
    await callProvider(
      { config: fakeConfig(), taskId: 't', runner, audit: audit as never },
      'gemini',
      { role: 'review', prompt: 'p', cwd: '/wt' }
    );
    expect(audit.record.mock.calls[0]?.[2]).toMatchObject({ cliVersion: 'codex-cli 0.179.0' });
    expect(audit.record.mock.calls[1]?.[2]).toMatchObject({ provider: 'gemini', cliVersion: null });
    expect(agentVersion).toHaveBeenCalledTimes(1);
  });

  it('sender ikke budsjett til leverandører som ikke kan håndheve det', async () => {
    runMock.mockResolvedValue(emptyResponse('codex', { ok: true }));
    await callProvider(
      {
        config: fakeConfig({ claudeMaxBudgetUsd: 5 }),
        taskId: 't',
        run: taskRun({ maxCostUsd: 1 }),
      },
      'codex',
      { role: 'review', prompt: 'p', cwd: '/wt' }
    );
    expect(runMock.mock.calls[0]?.[0].maxBudgetUsd).toBeUndefined();
  });

  it('v2.1.0: Claude får resten av kjøringens tak, og et kall stoppet av taket er ikke en leverandørfeil', async () => {
    const run = taskRun({ maxRunCostUsd: 0.25, usage: { ...emptyUsage(), costUsd: 2 } });
    const call = () =>
      callProvider({ config: fakeConfig({ claudeMaxBudgetUsd: 5 }), taskId: 't', run }, 'claude', {
        role: 'implement',
        prompt: 'p',
        cwd: '/wt',
      });
    // Et vanlig mislykket kall under taket går til pipelinen som før.
    runMock.mockResolvedValueOnce(emptyResponse('claude', { costUsd: 0.05 }));
    expect((await call()).ok).toBe(false);
    expect(runMock.mock.calls[0]?.[0].maxBudgetUsd).toBeCloseTo(0.25);
    runMock.mockResolvedValueOnce(emptyResponse('claude', { costUsd: 0.21 }));
    await expect(call()).rejects.toBeInstanceOf(RunBudgetExceededError);
    expect(runMock.mock.calls[1]?.[0].maxBudgetUsd).toBeCloseTo(0.2);
    await expect(call()).rejects.toBeInstanceOf(RunBudgetExceededError);
    expect(runMock).toHaveBeenCalledTimes(2);
  });

  it('v2.1.0: et vellykket kall som når taket, beholdes', async () => {
    const run = taskRun({ maxRunCostUsd: 0.25 });
    runMock.mockResolvedValue(emptyResponse('claude', { ok: true, costUsd: 0.3 }));
    const res = await callProvider({ config: fakeConfig(), taskId: 't', run }, 'claude', {
      role: 'plan',
      prompt: 'p',
      cwd: '/',
    });
    expect(res.ok).toBe(true);
  });

  it('kaller ikke leverandøren når budsjettet er brukt opp', async () => {
    const run = taskRun({ maxCostUsd: 0.5, usage: { ...emptyUsage(), costUsd: 0.5 } });
    await expect(
      callProvider({ config: fakeConfig(), taskId: 't', run }, 'claude', {
        role: 'plan',
        prompt: 'p',
        cwd: '/',
      })
    ).rejects.toBeInstanceOf(BudgetExceededError);
    expect(runMock).not.toHaveBeenCalled();
  });
});

describe('callStructured', () => {
  const schema = z.object({ approved: z.boolean() });
  const ctx = { config: fakeConfig(), taskId: 't' };
  const req = { role: 'review' as const, prompt: 'p', cwd: '/', jsonSchema: {} };

  it('leverandør som ikke kan startes gir ProviderUnavailableError', async () => {
    runMock.mockResolvedValue(emptyResponse('claude', { unavailable: true, errorTail: 'ENOENT' }));
    await expect(callStructured(ctx, 'claude', req, schema)).rejects.toBeInstanceOf(
      ProviderUnavailableError
    );
  });

  it('mislykket kall gir ProviderCallError', async () => {
    runMock.mockResolvedValue(emptyResponse('claude', { errorTail: 'boom' }));
    await expect(callStructured(ctx, 'claude', req, schema)).rejects.toBeInstanceOf(
      ProviderCallError
    );
  });

  it('svar med feil form gir StructuredOutputError', async () => {
    runMock.mockResolvedValue(emptyResponse('claude', { ok: true, text: '{"approved":"ja"}' }));
    await expect(callStructured(ctx, 'claude', req, schema)).rejects.toBeInstanceOf(
      StructuredOutputError
    );
  });

  it('gyldig svar valideres og returneres', async () => {
    runMock.mockResolvedValue(
      emptyResponse('claude', { ok: true, structured: { approved: true }, text: '' })
    );
    const { value } = await callStructured(ctx, 'claude', req, schema);
    expect(value).toEqual({ approved: true });
  });
});
