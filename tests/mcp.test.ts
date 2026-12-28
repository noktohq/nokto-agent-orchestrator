import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PKG_ROOT, resetConfigCache } from '../src/config.js';
import { createMcpServer } from '../src/mcp/tools.js';
import {
  applyEnv,
  createE2eWorld,
  e2eContract,
  git,
  happyResponses,
  writeFile,
  type E2eWorld,
} from './helpers/e2e.js';

/**
 * P1-5: MCP-serveren mot en ekte MCP-klient fra SDK-en, i samme prosess (InMemoryTransport)
 * og som egen prosess over stdio. Samme falske agenter, repo og GitHub som CLI-testene.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- JSON fra verktøyene
type Json = any;

const packageJson = JSON.parse(readFileSync(resolve(PKG_ROOT, 'package.json'), 'utf8')) as {
  version: string;
};

interface ToolResult {
  isError: boolean;
  text: string;
  json: Json;
}

let world: E2eWorld;
let restoreEnv: () => void;
let client: Client;

async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const res = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: Array<{ type: string; text?: string }>;
  };
  const text = res.content.map((c) => c.text ?? '').join('');
  let json: Json = null;
  try {
    json = JSON.parse(text) as Json;
  } catch {
    json = null;
  }
  return { isError: res.isError === true, text, json };
}

beforeEach(async () => {
  world = await createE2eWorld();
  restoreEnv = applyEnv(world.env);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createMcpServer().connect(serverTransport);
  client = new Client({ name: 'nokto-test', version: '1.0.0' });
  await client.connect(clientTransport);
});

afterEach(async () => {
  await client.close();
  restoreEnv();
  await world.close();
});

describe('MCP: verktøyene', () => {
  it('lister de ni verktøyene med inputskjema', async () => {
    expect(client.getServerVersion()?.version).toBe(packageJson.version);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'agent_cancel_task',
      'agent_doctor',
      'agent_get_status',
      'agent_plan_task',
      'agent_publish_task',
      'agent_resume_task',
      'agent_review_task',
      'agent_run_queue',
      'agent_run_task',
    ]);
    const run = tools.find((t) => t.name === 'agent_run_task');
    expect(Object.keys(run?.inputSchema.properties ?? {}).sort()).toEqual([
      'allowUnprotectedBase',
      'dryRun',
      'taskFile',
      'unsafeHost',
    ]);
    expect(run?.inputSchema.required).toEqual(['taskFile']);
  });

  it('agent_doctor finner de falske CLI-ene og sjekker basegrenen på forespørsel', async () => {
    const plain = await call('agent_doctor');
    expect(plain.isError).toBe(false);
    const byName = Object.fromEntries(plain.json.providers.map((p: Json) => [p.provider, p]));
    expect(byName.claude.available).toBe(true);
    expect(byName.codex.available).toBe(true);
    expect(plain.json.sandbox.available).toBe(false);
    expect(plain.json.readiness.ready).toBe(false);
    expect(plain.json.baseBranchProtection).toBeUndefined();

    world.github.protectedBase = false;
    const base = await call('agent_doctor', { baseBranch: 'main' });
    expect(base.json.baseBranchProtection.ok).toBe(false);
  });

  it('agent_run_task kjører hele flyten og gir PR; status, cancel og resume etterpå', async () => {
    const contract = e2eContract('mcp-happy');
    const res = await call('agent_run_task', {
      taskFile: world.contractFile(contract),
      unsafeHost: true,
    });
    expect(res.isError).toBe(false);
    expect(res.json.phase).toBe('pr_created');
    expect(world.calls().map((c) => c.key)).toEqual([
      'claude:plan',
      'codex:implement',
      'claude:review',
    ]);

    const list = await call('agent_get_status');
    expect(list.json).toEqual([expect.objectContaining({ id: contract.id, phase: 'pr_created' })]);
    const one = await call('agent_get_status', { taskId: contract.id });
    expect(one.json.prUrl).toBe(res.json.prUrl);

    // En fullført oppgave endres ikke av cancel eller resume.
    expect((await call('agent_cancel_task', { taskId: contract.id })).json.phase).toBe(
      'pr_created'
    );
    expect((await call('agent_resume_task', { taskId: contract.id })).json.phase).toBe(
      'pr_created'
    );
  });

  it('uten unsafeHost og uten Docker gir verktøyet en feil, ikke et unntak', async () => {
    const res = await call('agent_run_task', {
      taskFile: world.contractFile(e2eContract('mcp-nosandbox')),
    });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/^Feil: /);
    expect(world.calls().filter((c) => c.role === 'implement')).toHaveLength(0);
  });

  it('dryRun planlegger uten å implementere', async () => {
    const res = await call('agent_run_task', {
      taskFile: world.contractFile(e2eContract('mcp-dry')),
      dryRun: true,
      unsafeHost: true,
    });
    expect(res.json.dryRun).toBe(true);
    expect(world.calls().map((c) => c.key)).toEqual(['claude:plan']);
  });

  it('allowUnprotectedBase overstyrer en ubeskyttet basegren', async () => {
    world.github.protectedBase = false;
    const file = world.contractFile(e2eContract('mcp-base'));
    const blocked = await call('agent_run_task', { taskFile: file, unsafeHost: true });
    expect(blocked.isError).toBe(true);

    const ok = await call('agent_run_task', {
      taskFile: world.contractFile(e2eContract('mcp-base-override')),
      unsafeHost: true,
      allowUnprotectedBase: true,
    });
    expect(ok.json.phase).toBe('pr_created');
  });

  it('agent_resume_task gjenopptar etter leverandørfeil, og agent_cancel_task gjør den endelig', async () => {
    world.setResponses({ ...happyResponses(), 'claude:review': { isError: true } });
    const resumable = e2eContract('mcp-resume');
    const failed = await call('agent_run_task', {
      taskFile: world.contractFile(resumable),
      unsafeHost: true,
    });
    expect(failed.json.failure.kind).toBe('provider_error');
    expect((await call('agent_get_status')).json[0].resumable).toBe(true);

    world.setResponses(happyResponses());
    const resumed = await call('agent_resume_task', { taskId: resumable.id, unsafeHost: true });
    expect(resumed.json.phase).toBe('pr_created');

    world.setResponses({ ...happyResponses(), 'claude:review': { isError: true } });
    const cancellable = e2eContract('mcp-cancel');
    await call('agent_run_task', { taskFile: world.contractFile(cancellable), unsafeHost: true });
    const cancelled = await call('agent_cancel_task', { taskId: cancellable.id });
    expect(cancelled.json.phase).toBe('cancelled');
  });

  it('agent_publish_task oppretter PR etter at PR-opprettelsen feilet', async () => {
    world.github.pullsStatus = 500;
    const contract = e2eContract('mcp-publish');
    const run = await call('agent_run_task', {
      taskFile: world.contractFile(contract),
      unsafeHost: true,
    });
    expect(run.json.phase).toBe('completed');

    world.github.pullsStatus = 201;
    const published = await call('agent_publish_task', { taskId: contract.id });
    expect(published.json.phase).toBe('pr_created');

    const again = await call('agent_publish_task', { taskId: contract.id });
    expect(again.isError).toBe(true);
    expect(again.text).toContain('kan ikke publiseres');
  });

  it('agent_run_queue gir én PR per oppgave, og samme kall igjen kjører ingenting på nytt', async () => {
    const taskFiles = ['mcp-q1', 'mcp-q2'].map((id) => world.contractFile(e2eContract(id)));
    const first = await call('agent_run_queue', { taskFiles, unsafeHost: true, maxCostUsd: 5 });
    expect(first.isError).toBe(false);
    expect(first.json).toMatchObject({ ok: true, stopReason: null, maxCostUsd: 5 });
    expect(first.json.tasks.map((t: Json) => [t.id, t.outcome, t.prUrl])).toEqual([
      ['mcp-q1', 'pr_created', 'https://github.test/test-owner/test-repo/pull/1'],
      ['mcp-q2', 'pr_created', 'https://github.test/test-owner/test-repo/pull/2'],
    ]);
    const calls = world.calls().length;
    const again = await call('agent_run_queue', { taskFiles, unsafeHost: true });
    expect(again.json.tasks.map((t: Json) => t.outcome)).toEqual(['already_done', 'already_done']);
    expect(world.calls()).toHaveLength(calls);
  });

  it('agent_run_queue avviser en ugyldig kø før noe kjøres', async () => {
    const file = world.contractFile(e2eContract('mcp-dup'));
    const dup = await call('agent_run_queue', { taskFiles: [file, file], unsafeHost: true });
    expect(dup.isError).toBe(true);
    expect(dup.text).toContain('Oppgave-id "mcp-dup" står i både');
    for (const args of [{ taskFiles: [] }, { taskFiles: [file], maxCostUsd: 0 }]) {
      expect((await call('agent_run_queue', args)).isError).toBe(true);
    }
    expect(world.calls()).toEqual([]);
  });

  it('avbryter klienten agent_run_queue, startes ingen flere oppgaver', async () => {
    const plan = happyResponses()['claude:plan'] as object;
    world.setResponses({ ...happyResponses(), 'claude:plan': { ...plan, sleepMs: 600 } });
    const taskFiles = ['mcp-stop1', 'mcp-stop2'].map((id) => world.contractFile(e2eContract(id)));
    const stop = new AbortController();
    const pending = client
      .callTool(
        { name: 'agent_run_queue', arguments: { taskFiles, unsafeHost: true } },
        undefined,
        {
          signal: stop.signal,
        }
      )
      .catch((err: unknown) => err);
    await expect.poll(() => world.calls().length, { timeout: 10_000 }).toBeGreaterThan(0);
    stop.abort();
    expect(await pending).toBeInstanceOf(Error);
    const queueLog = (): string => {
      const dir = resolve(world.auditDir, 'queue');
      return readdirSync(dir)
        .map((f) => readFileSync(resolve(dir, f), 'utf8'))
        .join('');
    };
    await expect.poll(queueLog, { timeout: 15_000 }).toContain('queue_finished');
    expect(queueLog()).toContain('"stopReason":"aborted"');
    const status = (await call('agent_get_status')).json;
    expect(status.map((t: Json) => [t.id, t.phase])).toEqual([['mcp-stop1', 'pr_created']]);
  });

  it('agent_plan_task og agent_review_task', async () => {
    const file = world.contractFile(e2eContract('mcp-plan'));
    const plan = await call('agent_plan_task', { taskFile: file, unsafeHost: true });
    expect(plan.json.plan.filesExpectedToChange).toEqual(['notes/hello.md']);
    expect(plan.json.validation.approved).toBe(true);

    git(world.repo, 'checkout', '-q', '-b', 'feature');
    writeFile(world.repo, 'notes/hello.md', 'Hei fra agenten.\n');
    git(world.repo, 'add', 'notes/hello.md');
    git(world.repo, 'commit', '-q', '-m', 'hilsen');
    const review = await call('agent_review_task', {
      taskFile: file,
      worktreePath: world.repo,
      unsafeHost: true,
    });
    expect(review.isError).toBe(false);
    expect(review.json.approved).toBe(true);
    expect(review.json.reviewer).toBe('claude');
  });

  it('ukjent oppgave-id gir isError for status, resume, cancel og publish', async () => {
    for (const tool of [
      'agent_get_status',
      'agent_resume_task',
      'agent_cancel_task',
      'agent_publish_task',
    ]) {
      const res = await call(tool, { taskId: 'finnes-ikke' });
      expect(res.isError, tool).toBe(true);
      expect(res.text, tool).toBe('Feil: Ingen lagret oppgave med id "finnes-ikke".');
    }
  });

  it('feil i konfigurasjon eller kontraktfil gir isError med melding', async () => {
    const missingFile = await call('agent_plan_task', {
      taskFile: resolve(world.root, 'finnes-ikke.yaml'),
      unsafeHost: true,
    });
    expect(missingFile.isError).toBe(true);
    expect(missingFile.text).toContain('Kunne ikke lese oppgavefil');

    // Konfigurasjonen caches i prosessen; et nytt oppslag leser miljøet på nytt.
    delete process.env.AGENT_ORCH_REPO_ROOT;
    resetConfigCache();
    for (const [tool, args] of [
      ['agent_doctor', {}],
      ['agent_get_status', {}],
      ['agent_run_task', { taskFile: 'x.yaml' }],
      ['agent_run_queue', { taskFiles: ['x.yaml'] }],
      ['agent_review_task', { taskFile: 'x.yaml', worktreePath: '.' }],
      ['agent_resume_task', { taskId: 'x-1' }],
      ['agent_cancel_task', { taskId: 'x-1' }],
      ['agent_publish_task', { taskId: 'x-1' }],
    ] as const) {
      const res = await call(tool, args);
      expect(res.isError, tool).toBe(true);
      expect(res.text, tool).toContain('AGENT_ORCH_REPO_ROOT er ikke satt');
    }
  });

  it('ugyldige argumenter avvises av inputskjemaet', async () => {
    const res = await call('agent_run_task', { taskFile: 42 });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/taskFile|invalid/i);
    expect(world.calls()).toHaveLength(0);
  });
});

describe('MCP-serveren som egen prosess over stdio', () => {
  it('svarer på tools/list og kjører agent_run_task til PR', async () => {
    const transport = new StdioClientTransport({
      command: resolve(PKG_ROOT, 'node_modules', '.bin', 'tsx'),
      args: [resolve(PKG_ROOT, 'src', 'mcp', 'server.ts')],
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...world.env },
      stderr: 'pipe',
    });
    const stdioClient = new Client({ name: 'nokto-test-stdio', version: '1.0.0' });
    await stdioClient.connect(transport);
    try {
      const { tools } = await stdioClient.listTools();
      expect(tools).toHaveLength(9);
      const res = (await stdioClient.callTool({
        name: 'agent_run_task',
        arguments: { taskFile: world.contractFile(e2eContract('mcp-stdio')), unsafeHost: true },
      })) as { isError?: boolean; content: Array<{ text?: string }> };
      expect(res.isError).not.toBe(true);
      expect((JSON.parse(res.content[0]?.text ?? '{}') as Json).phase).toBe('pr_created');
    } finally {
      await stdioClient.close();
    }
  });
});
