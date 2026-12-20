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

const { buildClaudeArgv, ClaudeProvider } = await import('../../src/providers/claude.js');
const { IMPLEMENTER_DISALLOWED_TOOLS, READ_ONLY_DISALLOWED_TOOLS } =
  await import('../../src/providers/claudeTools.js');

function result(
  stdout: unknown,
  extra: Partial<ProviderInvocationResult> = {}
): ProviderInvocationResult {
  return {
    ok: true,
    exitCode: 0,
    stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout),
    stderr: '',
    durationMs: 12,
    timedOut: false,
    ...extra,
  };
}

const SUCCESS = {
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: '{"approved":true,"findings":[]}',
  structured_output: { approved: true, findings: [] },
  total_cost_usd: 0.05,
  usage: {
    input_tokens: 100,
    cache_creation_input_tokens: 20,
    cache_read_input_tokens: 30,
    output_tokens: 40,
  },
  modelUsage: { 'modell-a': { costUSD: 0.01 }, 'modell-b': { costUSD: 0.04 } },
};

describe('buildClaudeArgv', () => {
  it('har ingen prompt i argv: -p leser fra stdin', () => {
    const argv = buildClaudeArgv(fakeConfig(), { permissionMode: 'plan' });
    expect(argv).toEqual(['claude', '-p', '--output-format', 'json', '--permission-mode', 'plan']);
  });

  it('hardkoder aldri modellnavn, og legger til --model bare når den er konfigurert', () => {
    expect(buildClaudeArgv(fakeConfig(), { permissionMode: 'plan' })).not.toContain('--model');
    const argv = buildClaudeArgv(fakeConfig({ claudeModel: 'valgt-modell' }), {
      permissionMode: 'plan',
    });
    expect(argv.slice(argv.indexOf('--model'), argv.indexOf('--model') + 2)).toEqual([
      '--model',
      'valgt-modell',
    ]);
  });

  it('sender JSON-skjemaet som én streng og verktøylistene sist', () => {
    const schema = { type: 'object', properties: {} };
    const argv = buildClaudeArgv(fakeConfig(), {
      permissionMode: 'acceptEdits',
      maxBudgetUsd: 0.5,
      jsonSchema: schema,
      allowedTools: ['Read'],
      disallowedTools: ['Bash(git push *)'],
    });
    expect(argv[argv.indexOf('--json-schema') + 1]).toBe(JSON.stringify(schema));
    expect(argv[argv.indexOf('--max-budget-usd') + 1]).toBe('0.5');
    expect(argv.slice(-4)).toEqual([
      '--allowedTools',
      'Read',
      '--disallowedTools',
      'Bash(git push *)',
    ]);
  });
});

describe('ClaudeProvider', () => {
  afterEach(() => runCommandMock.mockReset());

  it('sender prompten på stdin og leser strukturert svar, kostnad, tokens og modell', async () => {
    runCommandMock.mockResolvedValue(result(SUCCESS));
    const provider = new ClaudeProvider(fakeConfig());
    const prompt = 'x'.repeat(500_000);
    const res = await provider.run({
      role: 'review',
      prompt,
      cwd: '/repo/wt',
      jsonSchema: { type: 'object' },
      timeoutMs: 1000,
    });

    const [argv, opts] = runCommandMock.mock.calls[0] ?? [];
    expect(argv).not.toContain(prompt);
    expect(opts?.input).toBe(prompt);
    expect(res.ok).toBe(true);
    expect(res.structured).toEqual({ approved: true, findings: [] });
    expect(res.costUsd).toBe(0.05);
    expect(res.inputTokens).toBe(150);
    expect(res.outputTokens).toBe(40);
    expect(res.model).toBe('modell-b');
    expect(res.unavailable).toBe(false);
  });

  it('leseroller kjører i plan-modus uten skriving eller skall', async () => {
    runCommandMock.mockResolvedValue(result(SUCCESS));
    await new ClaudeProvider(fakeConfig()).run({
      role: 'plan',
      prompt: 'p',
      cwd: '/repo',
      timeoutMs: 1000,
    });
    const [argv] = runCommandMock.mock.calls[0] ?? [];
    expect(argv?.[argv.indexOf('--permission-mode') + 1]).toBe('plan');
    const i = argv?.indexOf('--disallowedTools') ?? -1;
    expect(argv?.slice(i + 1)).toEqual(READ_ONLY_DISALLOWED_TOOLS);
  });

  it('implementering i runneren får acceptEdits, verktøylistene og skrivbar katalog', async () => {
    const exec = vi.fn<(req: RunnerExecRequest) => Promise<ProviderInvocationResult>>();
    exec.mockResolvedValue(result({ ...SUCCESS, structured_output: undefined }));
    const runner: Runner = {
      kind: 'docker',
      agentBin: (cli) => cli,
      availableAgents: async () => new Set(['claude']),
      exec,
      close: async () => undefined,
    };
    const signal = new AbortController().signal;
    await new ClaudeProvider(fakeConfig({ claudeBin: '/vert/claude' })).run({
      role: 'implement',
      prompt: 'gjør det',
      cwd: '/repo/wt',
      timeoutMs: 1000,
      signal,
      runner,
    });
    const req = exec.mock.calls[0]?.[0];
    expect(req?.argv[0]).toBe('claude');
    expect(req?.readOnly).toBe(false);
    expect(req?.input).toBe('gjør det');
    expect(req?.signal).toBe(signal);
    expect(req?.argv[req.argv.indexOf('--permission-mode') + 1]).toBe('acceptEdits');
    const i = req?.argv.indexOf('--disallowedTools') ?? -1;
    expect(req?.argv.slice(i + 1)).toEqual(IMPLEMENTER_DISALLOWED_TOOLS);
    expect(req?.argv).toContain('Bash(node *)');
  });

  it('leseroller i runneren monterer katalogen skrivebeskyttet', async () => {
    const exec = vi.fn<(req: RunnerExecRequest) => Promise<ProviderInvocationResult>>();
    exec.mockResolvedValue(result(SUCCESS));
    const runner: Runner = {
      kind: 'docker',
      agentBin: (cli) => cli,
      availableAgents: async () => new Set(['claude']),
      exec,
      close: async () => undefined,
    };
    await new ClaudeProvider(fakeConfig()).run({
      role: 'review',
      prompt: 'p',
      cwd: '/repo/wt',
      timeoutMs: 1000,
      runner,
    });
    expect(exec.mock.calls[0]?.[0].readOnly).toBe(true);
  });

  it('is_error gir ok=false selv med exit 0, og feilen havner i errorTail', async () => {
    runCommandMock.mockResolvedValue(
      result({
        type: 'result',
        subtype: 'error_max_budget_usd',
        is_error: true,
        errors: ['budsjett'],
      })
    );
    const res = await new ClaudeProvider(fakeConfig()).run({
      role: 'plan',
      prompt: 'p',
      cwd: '/repo',
      timeoutMs: 1000,
    });
    expect(res.ok).toBe(false);
    expect(res.errorTail).toContain('error_max_budget_usd');
  });

  it('ugyldig JSON er ikke suksess, og kostnad uten tall er null', async () => {
    runCommandMock.mockResolvedValue(result('ikke json'));
    const res = await new ClaudeProvider(fakeConfig()).run({
      role: 'plan',
      prompt: 'p',
      cwd: '/repo',
      timeoutMs: 1000,
    });
    expect(res.ok).toBe(false);
    expect(res.text).toBe('');
    expect(res.costUsd).toBeNull();
    expect(res.inputTokens).toBeNull();
  });

  it('binær som mangler gir unavailable (ENOENT på verten, exit 127 i containeren)', async () => {
    runCommandMock.mockResolvedValue(
      result('', { ok: false, exitCode: null, stderr: 'Error: spawn claude ENOENT' })
    );
    const res = await new ClaudeProvider(fakeConfig()).run({
      role: 'plan',
      prompt: 'p',
      cwd: '/repo',
      timeoutMs: 1000,
    });
    expect(res.unavailable).toBe(true);
  });

  it('arver ikke GITHUB_TOKEN på verten', async () => {
    const prev = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = 'ikke-til-agenten';
    try {
      runCommandMock.mockResolvedValue(result(SUCCESS));
      await new ClaudeProvider(fakeConfig()).run({
        role: 'plan',
        prompt: 'p',
        cwd: '/repo',
        timeoutMs: 1000,
      });
      const env = runCommandMock.mock.calls[0]?.[1].env as NodeJS.ProcessEnv | undefined;
      expect(env).toBeDefined();
      expect(env?.GITHUB_TOKEN).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prev;
    }
  });
});
