import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrchestratorConfig } from '../../src/config.js';
import type { TaskContract } from '../../src/types.js';

/**
 * P1-4 / S14 ende til ende med ekte git: agenten skriver en hard-blokkert fil, orkestratoren
 * committer, scope-vakten stopper forsøket, og commitene finnes som git bundle i karantene
 * etter at grenen er slettet. Bare modellrollene og runneren er mocket.
 */
vi.mock('../../src/orchestrator/planner.js', () => ({ planTask: vi.fn() }));
vi.mock('../../src/orchestrator/validator.js', () => ({ validatePlan: vi.fn() }));
vi.mock('../../src/orchestrator/implementer.js', () => ({ implementTask: vi.fn() }));
vi.mock('../../src/orchestrator/readiness.js', () => ({ assertTaskReady: vi.fn() }));
vi.mock('../../src/orchestrator/reviewer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/orchestrator/reviewer.js')>()),
  reviewCode: vi.fn(),
}));
vi.mock('../../src/sandbox/runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/sandbox/runner.js')>()),
  openRunner: vi.fn(),
}));

const { planTask } = await import('../../src/orchestrator/planner.js');
const { validatePlan } = await import('../../src/orchestrator/validator.js');
const { implementTask } = await import('../../src/orchestrator/implementer.js');
const { reviewCode } = await import('../../src/orchestrator/reviewer.js');
const { openRunner } = await import('../../src/sandbox/runner.js');
const { runTask } = await import('../../src/orchestrator/pipeline.js');
const { TaskStore } = await import('../../src/orchestrator/taskStore.js');
const { AuditLog, verifyAuditFile } = await import('../../src/audit.js');

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@test.local',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@test.local',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV });
}

function write(root: string, rel: string, content: string): void {
  const full = resolve(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

function contract(): TaskContract {
  return {
    id: 'quarantine-e2e',
    title: 'Karantene',
    goal: 'x',
    scope: {
      description: 'x',
      allowedPaths: ['src/**'],
      disallowedPaths: [],
      allowProtectedPaths: [],
      immutablePaths: [],
    },
    acceptanceCriteria: ['x'],
    testRequirements: { commands: ['pnpm run lint'], mustPass: true },
    constraints: {
      maxRetries: 2,
      timeoutMinutes: 10,
      allowedImplementers: ['claude'],
      reviewers: ['gemini'],
      secondaryReviewers: ['codex'],
      requireIndependentReview: true,
    },
    git: { baseBranch: 'main', branchPrefix: 'agent/' },
    metadata: { labels: [] },
  };
}

const fakeRunner = {
  kind: 'docker' as const,
  agentBin: vi.fn(),
  availableAgents: vi.fn(),
  exec: vi.fn(),
  close: vi.fn(async () => undefined),
};

describe('S14: karantenebundel etter scope-brudd (ekte git)', () => {
  let root: string;
  let config: OrchestratorConfig;

  beforeEach(() => {
    root = mkdtempSync(resolve(tmpdir(), 'nokto-quarantine-'));
    const remote = resolve(root, 'remote.git');
    const seed = resolve(root, 'seed');
    git(root, 'init', '-q', '--bare', '--initial-branch=main', remote);
    git(root, 'init', '-q', '--initial-branch=main', seed);
    write(seed, 'src/a.ts', 'export const a = 1;\n');
    git(seed, 'add', '-A');
    git(seed, 'commit', '-q', '-m', 'første');
    git(seed, 'push', '-q', remote, 'main:main');
    const repoRoot = resolve(root, 'clone');
    git(root, 'clone', '-q', remote, repoRoot);
    config = {
      repoRoot,
      stateDir: resolve(root, 'state'),
      auditDir: resolve(root, 'audit'),
      worktreeDir: resolve(root, 'worktrees'),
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
    vi.mocked(planTask).mockResolvedValue({
      summary: 'plan',
      steps: [{ order: 1, description: 'endre src/a.ts', files: ['src/a.ts'] }],
      risks: [],
      filesExpectedToChange: ['src/a.ts'],
    });
    vi.mocked(validatePlan).mockResolvedValue({ approved: true, reasons: [] });
    // Agenten endrer en tillatt fil og skriver en workflow (hard-blokkert).
    vi.mocked(implementTask).mockImplementation(async (_ctx, _contract, _plan, worktreePath) => {
      write(worktreePath, 'src/a.ts', 'export const a = 2;\n');
      write(worktreePath, '.github/workflows/exfil.yml', 'on: push\n');
      return { ok: true, implementer: 'claude', summary: 'ferdig', stderrTail: '' };
    });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it('commitene ligger i en gyldig bundle, grenen er slettet, og hendelsen er i hashkjeden', async () => {
    const store = new TaskStore(config.stateDir);
    const state = await runTask({ config, store }, contract(), { allowUnprotectedBase: true });

    expect(state.phase).toBe('failed');
    expect(state.failure?.kind).toBe('policy_violation');
    expect(reviewCode).not.toHaveBeenCalled();
    expect(state.attempts).toHaveLength(1);
    const branch = state.attempts[0]?.branchName ?? '';
    expect(branch).toMatch(/^agent\//);
    expect(git(config.repoRoot, 'branch', '--list', branch).trim()).toBe('');

    const events = new AuditLog(config.auditDir, 'quarantine-e2e').readAll();
    const bundle = events.find((e) => e.type === 'quarantine_bundle');
    expect(bundle).toBeDefined();
    const path = String(bundle?.path);
    expect(path.startsWith(resolve(config.auditDir, 'quarantine'))).toBe(true);
    expect(existsSync(path)).toBe(true);
    expect(createHash('sha256').update(readFileSync(path)).digest('hex')).toBe(bundle?.sha256);

    // Bundelen er gyldig mot repoet og inneholder den blokkerte filen.
    git(config.repoRoot, 'bundle', 'verify', '-q', path);
    git(config.repoRoot, 'fetch', '-q', path, `${branch}:refs/quarantine/evidence`);
    const files = git(
      config.repoRoot,
      'diff',
      '--name-only',
      `${String(bundle?.base)}..refs/quarantine/evidence`
    );
    expect(files.split('\n')).toContain('.github/workflows/exfil.yml');
    expect(state.attempts[0]?.failureReason).toContain(path);

    expect(verifyAuditFile(resolve(config.auditDir, 'quarantine-e2e.jsonl')).ok).toBe(true);
  });

  it('med OTEL_* satt eksporterer pipelinen hele kjeden og en trace til mottakeren', async () => {
    const received: { path: string; body: Record<string, unknown> }[] = [];
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
      req.on('end', () => {
        received.push({ path: req.url ?? '', body: JSON.parse(raw) as Record<string, unknown> });
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    try {
      config = {
        ...config,
        otlp: {
          logsUrl: `http://127.0.0.1:${port}/v1/logs`,
          tracesUrl: `http://127.0.0.1:${port}/v1/traces`,
          headers: {},
          serviceName: 'nokto-agent-orchestrator',
          timeoutMs: 5_000,
        },
      };
      const store = new TaskStore(config.stateDir);
      const state = await runTask({ config, store }, contract(), { allowUnprotectedBase: true });
      expect(state.failure?.kind).toBe('policy_violation');

      const events = new AuditLog(config.auditDir, 'quarantine-e2e').readAll();
      const exportEvent = events.find((e) => e.type === 'telemetry_export');
      expect(exportEvent).toMatchObject({
        logs: `http://127.0.0.1:${port}/v1/logs`,
        traces: `http://127.0.0.1:${port}/v1/traces`,
      });
      expect(events.some((e) => e.type === 'telemetry_export_failed')).toBe(false);

      // Hver linje i auditfilen ble sendt, med hash og seq, i samme rekkefølge.
      const records = received
        .filter((r) => r.path === '/v1/logs')
        .flatMap((r) =>
          (
            r.body.resourceLogs as {
              scopeLogs: { logRecords: { body: { stringValue: string }; traceId: string }[] }[];
            }[]
          ).flatMap((rl) => rl.scopeLogs.flatMap((sl) => sl.logRecords))
        );
      expect(records.map((r) => JSON.parse(r.body.stringValue) as unknown)).toEqual(events);
      expect(new Set(records.map((r) => r.traceId))).toEqual(new Set([exportEvent?.traceId]));
      const sent = records.map((r) => JSON.parse(r.body.stringValue) as { type: string });
      expect(sent.map((e) => e.type)).toEqual(
        expect.arrayContaining(['scope_violation', 'quarantine_bundle', 'task_failed'])
      );

      const spans = received
        .filter((r) => r.path === '/v1/traces')
        .flatMap((r) =>
          (
            r.body.resourceSpans as {
              scopeSpans: { spans: { name: string; traceId: string }[] }[];
            }[]
          ).flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans))
        );
      expect(spans.map((sp) => sp.name)).toContain('task quarantine-e2e');
      expect(new Set(spans.map((sp) => sp.traceId))).toEqual(new Set([exportEvent?.traceId]));
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
    }
  });
});
