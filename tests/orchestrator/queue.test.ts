import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyEnv,
  createE2eWorld,
  e2eContract,
  happyResponses,
  type E2eWorld,
} from '../helpers/e2e.js';
import { fakeConfig } from '../helpers/config.js';
import { loadConfig, type OrchestratorConfig } from '../../src/config.js';
import {
  costWarnings,
  loadQueue,
  QueueError,
  runQueue,
  type QueueItem,
} from '../../src/orchestrator/queue.js';
import { parseTokenPrice } from '../../src/providers/pricing.js';
import { cancelTask } from '../../src/orchestrator/pipeline.js';
import { TaskStore } from '../../src/orchestrator/taskStore.js';
import type { TaskContract } from '../../src/types.js';

/**
 * v2.1.0: oppgavekøen mot falske agenter, et ekte git-repo og en falsk GitHub-server. CLI- og
 * MCP-inngangene testes i tests/cli.test.ts og tests/mcp.test.ts.
 */

let world: E2eWorld;
let restoreEnv: () => void;
let config: OrchestratorConfig;
let store: TaskStore;

beforeEach(async () => {
  world = await createE2eWorld();
  restoreEnv = applyEnv(world.env);
  config = loadConfig();
  store = new TaskStore(config.stateDir);
});

afterEach(async () => {
  restoreEnv();
  await world.close();
});

function files(...ids: string[]): string[] {
  return ids.map((id) => world.contractFile(e2eContract(id)));
}

function queueEvents(queueId: string): Record<string, unknown>[] {
  return readFileSync(resolve(world.auditDir, 'queue', `${queueId}.jsonl`), 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('loadQueue', () => {
  it('beholder rekkefølgen', () => {
    const items = loadQueue(files('q-b', 'q-a', 'q-c'), store);
    expect(items.map((i) => i.contract.id)).toEqual(['q-b', 'q-a', 'q-c']);
  });

  it('en tom kø avvises', () => {
    expect(() => loadQueue([], store)).toThrow(QueueError);
  });

  it('samler alle feilene: ugyldig fil, manglende fil og lik id', () => {
    const [a] = files('q-a');
    const copy = resolve(world.root, 'kopi.json');
    writeFileSync(copy, readFileSync(a as string, 'utf8'));
    const broken = resolve(world.root, 'feil.json');
    writeFileSync(broken, '{"id": "q-x"}');
    const missing = resolve(world.root, 'finnes-ikke.yaml');
    let text = '';
    try {
      loadQueue([a as string, copy, broken, missing], store);
    } catch (err) {
      expect(err).toBeInstanceOf(QueueError);
      text = (err as Error).message;
    }
    expect(text).toContain('Oppgave-id "q-a" står i både');
    expect(text).toContain('feil.json');
    expect(text).toContain('finnes-ikke.yaml');
    expect(text.split('\n')).toHaveLength(4);
  });
});

describe('costWarnings', () => {
  const item = (constraints: Partial<TaskContract['constraints']> = {}): QueueItem => {
    const base = e2eContract('q-cost');
    return {
      file: 'q.yaml',
      contract: { ...base, constraints: { ...base.constraints, ...constraints } },
    };
  };
  const price = parseTokenPrice('input=1,output=10');

  it('uten noen grense: ber om en, og nevner ikke priser', () => {
    const out = costWarnings(fakeConfig(), [item()], undefined);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(/Ingen kostnadsgrense for q-cost/);
  });

  it('med tak: sier fra om leverandører uten pris', () => {
    expect(costWarnings(fakeConfig(), [item()], 5)).toEqual([
      expect.stringContaining('AGENT_CODEX_PRICE_USD_PER_MTOK'),
    ]);
    const gemini = item({ secondaryReviewers: ['codex', 'gemini'] });
    expect(costWarnings(fakeConfig({ geminiApiKey: 'falsk' }), [gemini], 5)).toHaveLength(2);
    // Uten nøkkel brukes Gemini ikke, og da er prisen uten betydning.
    expect(costWarnings(fakeConfig(), [gemini], 5)).toHaveLength(1);
    expect(costWarnings(fakeConfig({ codexPrice: price }), [item()], 5)).toEqual([]);
  });

  it('oppgavens eget budsjett er også en grense', () => {
    const out = costWarnings(
      fakeConfig({ codexPrice: price }),
      [item({ maxCostUsd: 1 })],
      undefined
    );
    expect(out).toEqual([]);
  });
});

describe('runQueue', () => {
  it('avviser et ugyldig kostnadstak før noe kjøres', async () => {
    const items = loadQueue(files('q-a'), store);
    for (const maxCostUsd of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        runQueue({ config, store }, items, { unsafeHost: true, maxCostUsd })
      ).rejects.toBeInstanceOf(QueueError);
    }
    expect(world.calls()).toEqual([]);
    expect(store.exists('q-a')).toBe(false);
  });

  it('et avbrutt signal: oppgaven som kjører fullføres, og ingen flere startes', async () => {
    const items = loadQueue(files('q-a', 'q-b', 'q-c'), store);
    const stop = new AbortController();
    const report = await runQueue({ config, store }, items, {
      unsafeHost: true,
      signal: stop.signal,
      onProgress: (line) => {
        if (line.includes('q-a: starter')) stop.abort();
      },
    });
    expect(report.stopReason).toBe('aborted');
    expect(report.ok).toBe(false);
    expect(report.tasks.map((t) => t.outcome)).toEqual([
      'pr_created',
      'not_started',
      'not_started',
    ]);
    expect(store.exists('q-b')).toBe(false);
  });

  it('en låst oppgave gir error for den, og de andre kjøres', async () => {
    const items = loadQueue(files('q-a', 'q-b'), store);
    const lock = store.acquireLock('q-a');
    try {
      const report = await runQueue({ config, store }, items, { unsafeHost: true });
      expect(report.tasks.map((t) => t.outcome)).toEqual(['error', 'pr_created']);
      expect(report.tasks[0]?.error).toMatch(/q-a/);
      expect(report.stopReason).toBeNull();
      expect(report.ok).toBe(false);
    } finally {
      lock.release();
    }
  });

  it('en kansellert oppgave går til neste og kjøres ikke igjen', async () => {
    const items = loadQueue(files('q-a', 'q-b'), store);
    let cancelled = false;
    world.setResponses({
      ...happyResponses(),
      'codex:implement': [
        { sleepMs: 20_000 },
        { files: { 'notes/hello.md': 'Hei fra agenten.\n' }, message: 'ok' },
      ],
    });
    const poll = setInterval(() => {
      if (!cancelled && world.calls().some((c) => c.key === 'codex:implement')) {
        cancelled = true;
        cancelTask(store, 'q-a');
      }
    }, 25);
    try {
      const report = await runQueue({ config, store }, items, {
        unsafeHost: true,
        cancelPollMs: 25,
      });
      expect(report.tasks.map((t) => t.outcome)).toEqual(['cancelled', 'pr_created']);
    } finally {
      clearInterval(poll);
    }
    const again = await runQueue({ config, store }, items, { unsafeHost: true });
    expect(again.tasks.map((t) => t.outcome)).toEqual(['cancelled', 'already_done']);
    expect(again.calls).toBe(0);
  });

  it('auditloggen for køen er en gyldig kjede med ett punkt per oppgave', async () => {
    const items = loadQueue(files('q-a', 'q-b'), store);
    const report = await runQueue({ config, store }, items, { unsafeHost: true, maxCostUsd: 5 });
    expect(readdirSync(resolve(world.auditDir, 'queue'))).toEqual([`${report.queueId}.jsonl`]);
    const events = queueEvents(report.queueId);
    expect(events.map((e) => e['type'])).toEqual([
      'queue_started',
      'queue_task_finished',
      'queue_task_finished',
      'queue_finished',
    ]);
    expect(events[0]).toMatchObject({ tasks: ['q-a', 'q-b'], maxCostUsd: 5 });
    expect(events[1]).toMatchObject({ task: 'q-a', outcome: 'pr_created', failureKind: null });
    expect(events[3]).toMatchObject({ ok: true, stopReason: null, costUsd: report.costUsd });
    // Oppgavens egen logg viser hvilken kø den kom fra, og taket den fikk.
    const own = readFileSync(resolve(world.auditDir, 'q-a.jsonl'), 'utf8');
    expect(own).toContain(`"queueId":"${report.queueId}"`);
    expect(own).toContain('"maxRunCostUsd":5');
  });
});
