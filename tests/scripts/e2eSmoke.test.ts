import { copyFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PKG_ROOT } from '../../src/config.js';
import {
  E2eSmokeError,
  optionsFromEnv,
  runE2eSmoke,
  smokeContract,
  smokeTarget,
  type E2eSmokeOptions,
} from '../../scripts/e2eSmoke.js';
import {
  applyEnv,
  createE2eWorld,
  FAKE_GITHUB_TOKEN,
  git,
  type E2eWorld,
  type FakeResponses,
} from '../helpers/e2e.js';

/**
 * P1-5: røyktestskriptet mot de falske agentene, en lokal bare-remote og en falsk GitHub.
 * Ingen modellkall og ingen nett. Den ekte kjøringen er .github/workflows/e2e-smoke.yml.
 */

const RUN_ID = 'test-1';
const target = smokeTarget(RUN_ID);

function responses(
  files: Record<string, string> = { [target.path]: target.content }
): FakeResponses {
  return {
    'claude:plan': {
      structured: {
        summary: 'Lag røyktestfilen.',
        steps: [{ order: 1, description: `Opprett ${target.path}.`, files: [target.path] }],
        risks: [],
        filesExpectedToChange: [target.path],
      },
    },
    'codex:implement': { message: 'Filen er laget.', files },
    'claude:review': { structured: { approved: true, findings: [] } },
  };
}

let world: E2eWorld;
let restoreEnv: () => void;
let logLines: string[];

function options(overrides: Partial<E2eSmokeOptions> = {}): E2eSmokeOptions {
  return {
    repoDir: world.repo,
    owner: 'test-owner',
    repo: 'test-repo',
    token: FAKE_GITHUB_TOKEN,
    apiBase: world.github.url,
    baseBranch: 'main',
    runId: RUN_ID,
    maxCostUsd: 1,
    unsafeHost: true,
    allowUnprotectedBase: false,
    keepPr: false,
    ...overrides,
  };
}

async function smoke(overrides: Partial<E2eSmokeOptions> = {}) {
  return runE2eSmoke(options(overrides), (line) => logLines.push(line));
}

beforeEach(async () => {
  world = await createE2eWorld();
  // Testrepoet trenger sjekkskriptet på main, slik RUNBOOK beskriver.
  mkdirSync(resolve(world.repo, 'scripts'), { recursive: true });
  copyFileSync(
    resolve(PKG_ROOT, 'e2e', 'test-repo', 'scripts', 'e2e-check.mjs'),
    resolve(world.repo, 'scripts', 'e2e-check.mjs')
  );
  git(world.repo, 'add', 'scripts/e2e-check.mjs');
  git(world.repo, 'commit', '-q', '-m', 'e2e-sjekk');
  git(world.repo, 'push', '-q', 'origin', 'main');
  world.setResponses(responses());
  restoreEnv = applyEnv(world.env);
  logLines = [];
});

afterEach(async () => {
  restoreEnv();
  await world.close();
});

describe('e2e-røyktest mot falske agenter', () => {
  it('lager PR med nøyaktig én fil, sjekker den mot GitHub og rydder opp', async () => {
    const result = await smoke();
    expect(result).toMatchObject({
      taskId: `e2e-smoke-${RUN_ID}`,
      prNumber: 1,
      prUrl: 'https://github.test/test-owner/test-repo/pull/1',
      cleanedUp: true,
    });
    expect(result.branch).toMatch(/^agent\/e2e-smoke-test-1/);
    expect(world.calls().map((c) => c.key)).toEqual([
      'claude:plan',
      'codex:implement',
      'claude:review',
    ]);
    const methods = world.github.requests.map((r) => `${r.method} ${r.path.split('?')[0]}`);
    expect(methods).toEqual(
      expect.arrayContaining([
        'POST /repos/test-owner/test-repo/pulls',
        'GET /repos/test-owner/test-repo/pulls/1',
        'GET /repos/test-owner/test-repo/pulls/1/files',
        'PATCH /repos/test-owner/test-repo/pulls/1',
        `DELETE /repos/test-owner/test-repo/git/refs/heads/${result.branch}`,
      ])
    );
    expect(world.github.requests.every((r) => r.authorized)).toBe(true);
    // Grenen er slettet i remoten, og main er urørt.
    expect(git(world.remote, 'branch', '--list', 'agent/*').trim()).toBe('');
    expect(git(world.remote, 'ls-tree', '-r', '--name-only', 'main')).not.toContain('e2e/');
    // Miljøet er satt tilbake.
    expect(process.env.AGENT_CLAUDE_MAX_BUDGET_USD).toBeUndefined();
  });

  it('E2E_KEEP_PR lar PR-en og grenen stå', async () => {
    const result = await smoke({ keepPr: true });
    expect(result.cleanedUp).toBe(false);
    expect(world.github.requests.some((r) => r.method === 'PATCH')).toBe(false);
    expect(git(world.remote, 'show', `${result.branch}:${target.path}`)).toBe(target.content);
  });

  it('feil innhold stoppes av testkommandoen, og ingen PR lages', async () => {
    world.setResponses(responses({ [target.path]: 'noe annet\n' }));
    await expect(smoke()).rejects.toThrow(/fasen failed/);
    expect(world.github.requests.some((r) => r.path.endsWith('/pulls'))).toBe(false);
  });

  it('en ekstra fil utenfor scope stoppes', async () => {
    world.setResponses(responses({ [target.path]: target.content, 'e2e/annet.md': 'ekstra\n' }));
    await expect(smoke()).rejects.toThrow(/fasen failed \(policy_violation/);
  });

  it('ubeskyttet basegren stopper før run, med mindre det er tillatt', async () => {
    world.github.protectedBase = false;
    await expect(smoke()).rejects.toThrow(/doctor fant problemer/);
    expect(world.calls()).toHaveLength(0);

    const result = await smoke({ allowUnprotectedBase: true });
    expect(result.prNumber).toBe(1);
  });

  it('mangler testrepoet sjekkskriptet, stopper den før noe kjøres', async () => {
    git(world.repo, 'rm', '-q', 'scripts/e2e-check.mjs');
    await expect(smoke()).rejects.toThrow(/mangler scripts\/e2e-check\.mjs/);
    expect(world.calls()).toHaveLength(0);
  });

  it('kostnad over grensen stopper oppgaven som budget_exceeded', async () => {
    const r = responses();
    world.setResponses({ ...r, 'claude:plan': { ...r['claude:plan'], costUsd: 0.4 } });
    await expect(smoke({ maxCostUsd: 0.1 })).rejects.toThrow(/fasen failed \(budget_exceeded/);
  });
});

describe('optionsFromEnv', () => {
  const base = { E2E_REPO_DIR: '/tmp/x', E2E_REPO: 'o/r', GITHUB_TOKEN: 't' };

  it('standardverdier', () => {
    const opts = optionsFromEnv({ ...base, E2E_RUN_ID: 'abc' });
    expect(opts).toMatchObject({
      owner: 'o',
      repo: 'r',
      baseBranch: 'main',
      maxCostUsd: 1,
      apiBase: 'https://api.github.com',
      unsafeHost: false,
      allowUnprotectedBase: false,
      keepPr: false,
      runId: 'abc',
    });
    expect(optionsFromEnv(base).runId).toMatch(/^\d{14}$/);
  });

  it('avviser manglende og ugyldige verdier', () => {
    expect(() => optionsFromEnv({})).toThrow(/E2E_REPO_DIR, E2E_REPO, GITHUB_TOKEN/);
    expect(() => optionsFromEnv({ ...base, E2E_REPO: 'bare-navn' })).toThrow(E2eSmokeError);
    expect(() => optionsFromEnv({ ...base, E2E_REPO: 'a/b/c' })).toThrow(/owner\/name/);
    expect(() => optionsFromEnv({ ...base, E2E_MAX_COST_USD: '0' })).toThrow(/E2E_MAX_COST_USD/);
    expect(() => optionsFromEnv({ ...base, E2E_MAX_COST_USD: '50' })).toThrow(/høyst 5/);
    expect(() => optionsFromEnv({ ...base, E2E_RUN_ID: 'Feil Id' })).toThrow(/E2E_RUN_ID/);
  });

  it('kontrakten er gyldig og begrenset til én fil', () => {
    const c = smokeContract({ runId: 'x1', baseBranch: 'main', maxCostUsd: 0.5 });
    expect(c.scope.allowedPaths).toEqual(['e2e/smoke-x1.md']);
    expect(c.constraints.maxCostUsd).toBe(0.5);
    expect(c.constraints.maxRetries).toBe(0);
  });
});
