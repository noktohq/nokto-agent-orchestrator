import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderInvocationResult } from '../../src/types.js';
import type { Runner, RunnerExecRequest } from '../../src/sandbox/runner.js';
import { fakeConfig } from '../helpers/config.js';

const runCommandMock =
  vi.fn<
    (argv: readonly string[], opts: Record<string, unknown>) => Promise<ProviderInvocationResult>
  >();

vi.mock('../../src/providers/exec.js', () => ({
  runCommand: (argv: readonly string[], opts: Record<string, unknown>) =>
    runCommandMock(argv, opts),
  tail: (text: string) => text,
}));

const { buildCodexArgv, CodexProvider, parseCodexEvents } =
  await import('../../src/providers/codex.js');

const JSONL = [
  '{"type":"thread.started","thread_id":"t"}',
  '{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":40,"output_tokens":7}}',
  'ikke json',
  '{"type":"turn.completed","usage":{"input_tokens":5,"output_tokens":3}}',
].join('\n');

function writesOutput(text: string, stdout = JSONL) {
  return async (argv: readonly string[]): Promise<ProviderInvocationResult> => {
    writeFileSync(argv[argv.indexOf('-o') + 1] as string, text, 'utf8');
    return { ok: true, exitCode: 0, stdout, stderr: '', durationMs: 5, timedOut: false };
  };
}

describe('buildCodexArgv', () => {
  it('-a står før exec, prompten leses fra stdin (-), og ingen farlige flagg', () => {
    const argv = buildCodexArgv(fakeConfig({ codexModel: 'm' }), {
      cwd: '/wt',
      sandbox: 'read-only',
      outputFile: '/tmp/o',
      schemaFile: '/tmp/s.json',
    });
    expect(argv.slice(0, 4)).toEqual(['codex', '-a', 'never', 'exec']);
    expect(argv.at(-1)).toBe('-');
    expect(argv[argv.indexOf('--output-schema') + 1]).toBe('/tmp/s.json');
    expect(argv[argv.indexOf('-m') + 1]).toBe('m');
    expect(argv).not.toContain('--yolo');
    expect(argv).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(argv).not.toContain('danger-full-access');
    expect(argv).not.toContain('--');
  });
});

describe('parseCodexEvents', () => {
  it('summerer usage fra turn.completed og samler feil', () => {
    const usage = parseCodexEvents(
      `${JSONL}\n{"type":"turn.failed","error":{"message":"kvote"}}\n{"type":"error","message":"nett"}`
    );
    expect(usage.inputTokens).toBe(105);
    expect(usage.cachedInputTokens).toBe(40);
    expect(usage.outputTokens).toBe(10);
    expect(usage.errors).toEqual(['kvote', 'nett']);
  });

  it('gir null uten turn.completed', () => {
    expect(parseCodexEvents('').inputTokens).toBeNull();
  });
});

describe('CodexProvider', () => {
  afterEach(() => runCommandMock.mockReset());

  it('implementering: workspace-write, prompt på stdin, sluttsvar og tokens', async () => {
    runCommandMock.mockImplementation(writesOutput('ferdig implementert'));
    const res = await new CodexProvider(fakeConfig()).run({
      role: 'implement',
      prompt: '-starter med bindestrek',
      cwd: '/repo/.worktrees/t-1',
      timeoutMs: 1000,
    });
    const [argv, opts] = runCommandMock.mock.calls[0] ?? [];
    expect(argv?.[argv.indexOf('-s') + 1]).toBe('workspace-write');
    expect(argv).not.toContain('-starter med bindestrek');
    expect(opts?.input).toBe('-starter med bindestrek');
    expect(res.ok).toBe(true);
    expect(res.text).toBe('ferdig implementert');
    expect(res.inputTokens).toBe(105);
    expect(res.costUsd).toBeNull();
  });

  it('P1-2: med pris beregnes kostnaden fra tokens, med cachede for seg', async () => {
    runCommandMock.mockImplementation(writesOutput('ok'));
    const price = { input: 2, output: 8, cached: 0.5 };
    const res = await new CodexProvider(fakeConfig({ codexPrice: price })).run({
      role: 'implement',
      prompt: 'p',
      cwd: '/repo/.worktrees/t-1',
      timeoutMs: 1000,
    });
    expect(res.costUsd).toBeCloseTo((65 * 2 + 40 * 0.5 + 10 * 8) / 1e6, 10);
    expect(res.costEstimated).toBe(true);
  });

  it('leseroller: read-only og skjemafil som slettes etterpå', async () => {
    let schemaPath = '';
    runCommandMock.mockImplementation(async (argv) => {
      schemaPath = argv[argv.indexOf('--output-schema') + 1] as string;
      expect(JSON.parse(readFileSync(schemaPath, 'utf8'))).toEqual({ type: 'object' });
      return writesOutput('{"approved":true,"findings":[]}')(argv);
    });
    await new CodexProvider(fakeConfig()).run({
      role: 'secondary_review',
      prompt: 'se over',
      cwd: '/repo/.worktrees/t-1',
      jsonSchema: { type: 'object' },
      timeoutMs: 1000,
    });
    const [argv] = runCommandMock.mock.calls[0] ?? [];
    expect(argv?.[argv.indexOf('-s') + 1]).toBe('read-only');
    expect(existsSync(dirname(schemaPath))).toBe(false);
  });

  it('i runneren: katalogen for resultatfilen er skrivbar, worktreet skrivebeskyttet for leseroller', async () => {
    const exec = vi.fn<(req: RunnerExecRequest) => Promise<ProviderInvocationResult>>();
    exec.mockImplementation(async (req) => writesOutput('{}')(req.argv));
    const runner: Runner = {
      kind: 'docker',
      agentBin: (cli) => cli,
      availableAgents: async () => new Set(['codex']),
      exec,
      close: async () => undefined,
    };
    await new CodexProvider(fakeConfig({ codexBin: '/vert/codex' })).run({
      role: 'review',
      prompt: 'p',
      cwd: '/repo/wt',
      timeoutMs: 1000,
      runner,
    });
    const req = exec.mock.calls[0]?.[0];
    expect(req?.argv[0]).toBe('codex');
    expect(req?.readOnly).toBe(true);
    expect(req?.input).toBe('p');
    const out = req?.argv[req.argv.indexOf('-o') + 1] as string;
    expect(req?.writableDirs).toEqual([dirname(out)]);
  });

  it('feil eller tidsavbrudd er aldri suksess, og feil fra JSONL havner i errorTail', async () => {
    runCommandMock.mockResolvedValue({
      ok: false,
      exitCode: 1,
      stdout: '{"type":"turn.failed","error":{"message":"modellen svarte ikke"}}',
      stderr: '',
      durationMs: 5,
      timedOut: false,
    });
    const res = await new CodexProvider(fakeConfig()).run({
      role: 'implement',
      prompt: 'p',
      cwd: '/wt',
      timeoutMs: 1000,
    });
    expect(res.ok).toBe(false);
    expect(res.text).toBe('');
    expect(res.errorTail).toContain('modellen svarte ikke');
  });

  it('exit 127 gir unavailable', async () => {
    runCommandMock.mockResolvedValue({
      ok: false,
      exitCode: 127,
      stdout: '',
      stderr: 'exec: "codex": executable file not found in $PATH',
      durationMs: 5,
      timedOut: false,
    });
    const res = await new CodexProvider(fakeConfig()).run({
      role: 'review',
      prompt: 'p',
      cwd: '/wt',
      timeoutMs: 1000,
    });
    expect(res.unavailable).toBe(true);
  });

  it('avviser implementering når konfigen ikke er workspace-write', async () => {
    await expect(
      new CodexProvider(
        fakeConfig({ codexSandbox: 'danger-full-access' as unknown as 'workspace-write' })
      ).run({ role: 'implement', prompt: 'p', cwd: '/wt', timeoutMs: 1000 })
    ).rejects.toThrow(/ikke tillatt/);
    expect(runCommandMock).not.toHaveBeenCalled();
  });
});
