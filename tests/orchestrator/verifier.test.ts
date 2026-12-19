import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runVerify, tokenizeCommand } from '../../src/orchestrator/verifier.js';
import { HostRunner } from '../../src/sandbox/runner.js';
import type { TaskContract } from '../../src/types.js';

describe('tokenizeCommand', () => {
  it('splitter enkle kommandoer på mellomrom', () => {
    expect(tokenizeCommand('pnpm run lint')).toEqual(['pnpm', 'run', 'lint']);
  });

  it('respekterer doble og enkle anførselstegn', () => {
    expect(tokenizeCommand('node -e "console.log(1)"')).toEqual(['node', '-e', 'console.log(1)']);
    expect(tokenizeCommand("git commit -m 'en melding med mellomrom'")).toEqual([
      'git',
      'commit',
      '-m',
      'en melding med mellomrom',
    ]);
  });

  it('håndterer flere mellomrom uten tomme tokens', () => {
    expect(tokenizeCommand('pnpm   run    lint')).toEqual(['pnpm', 'run', 'lint']);
  });

  it('returnerer tom liste for tom streng', () => {
    expect(tokenizeCommand('')).toEqual([]);
    expect(tokenizeCommand('   ')).toEqual([]);
  });
});

function baseContract(commands: string[]): TaskContract {
  return {
    id: 'verify-test',
    title: 'Verify test',
    goal: 'Test',
    scope: {
      description: 'x',
      allowedPaths: ['**'],
      disallowedPaths: [],
      allowProtectedPaths: [],
      immutablePaths: [],
    },
    acceptanceCriteria: ['x'],
    testRequirements: { commands, mustPass: true },
    constraints: {
      maxRetries: 0,
      timeoutMinutes: 1,
      allowedImplementers: ['claude'],
      reviewers: ['claude', 'gemini'],
      secondaryReviewers: ['codex', 'gemini'],
      requireIndependentReview: true,
    },
    git: { baseBranch: 'main', branchPrefix: 'agent/' },
    metadata: { labels: [] },
  };
}

describe('runVerify (ekte kommandokjøring på verten)', () => {
  let dir: string;
  let runner: HostRunner;

  beforeEach(() => {
    dir = mkdtempSync(resolve(tmpdir(), 'nokto-verify-'));
    execFileSync('git', ['init', '--initial-branch=main'], { cwd: dir });
    writeFileSync(resolve(dir, 'fail.js'), 'process.exit(1);\n');
    writeFileSync(resolve(dir, 'env.js'), 'process.stdout.write(JSON.stringify(process.env));\n');
    runner = new HostRunner(config);
  });

  afterEach(async () => {
    await runner.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const config = {
    repoRoot: '',
    stateDir: '',
    auditDir: '',
    worktreeDir: '',
    claudeBin: 'claude',
    claudeModel: undefined,
    claudeMaxBudgetUsd: undefined,
    claudeTimeoutSec: 900,
    codexBin: 'codex',
    codexModel: undefined,
    codexSandbox: 'workspace-write' as const,
    codexTimeoutSec: 1800,
    geminiApiKey: undefined,
    geminiModel: 'gemini-3.5-flash',
    geminiTimeoutSec: 600,
    githubToken: undefined,
    githubApiBase: 'https://api.github.com',
    githubOwner: undefined,
    githubRepo: undefined,
  };

  it('rapporterer passed=true når alle kommandoer lykkes', async () => {
    const result = await runVerify(config, baseContract(['git status']), dir, runner);
    expect(result.passed).toBe(true);
    expect(result.commands[0]?.passed).toBe(true);
  });

  it('rapporterer passed=false når en kommando feiler', async () => {
    const result = await runVerify(config, baseContract(['node fail.js']), dir, runner);
    expect(result.passed).toBe(false);
    expect(result.commands[0]?.passed).toBe(false);
    expect(result.commands[0]?.exitCode).toBe(1);
  });

  it('mustPass=false gir passed=true selv om en kommando feiler', async () => {
    const contract = baseContract(['node fail.js']);
    contract.testRequirements.mustPass = false;
    const result = await runVerify(config, contract, dir, runner);
    expect(result.passed).toBe(true);
    expect(result.commands[0]?.passed).toBe(false);
  });

  it('blokkerer kommandoer som ikke er på allowlisten i stedet for å kjøre dem', async () => {
    const result = await runVerify(config, baseContract(['rm -rf /tmp/whatever']), dir, runner);
    expect(result.passed).toBe(false);
    expect(result.commands[0]?.passed).toBe(false);
    expect(result.commands[0]?.stderrTail).toContain('ikke på allowlisten');
  });

  it('S3: kommandoene får allowlist-miljø og tom HOME, ikke orkestratorens hemmeligheter', async () => {
    const secrets = {
      AWS_SECRET_ACCESS_KEY: 'aws-' + 'verdi',
      DATABASE_URL: 'postgres://u:' + 'p@db/x',
      FOO_API_KEY: 'foo-' + 'verdi',
      GITHUB_TOKEN: 'gh-' + 'verdi',
    };
    const saved = Object.fromEntries(Object.keys(secrets).map((k) => [k, process.env[k]]));
    Object.assign(process.env, secrets);
    try {
      const result = await runVerify(config, baseContract(['node env.js']), dir, runner);
      expect(result.passed).toBe(true);
      const env = JSON.parse(result.commands[0]?.stdoutTail ?? '{}') as Record<string, string>;
      for (const name of Object.keys(secrets)) expect(env[name]).toBeUndefined();
      expect(env.CI).toBe('1');
      expect(env.PATH).toBe(process.env.PATH);
      expect(env.HOME).not.toBe(process.env.HOME);
      expect(readdirSync(env.HOME ?? '/nonexistent')).toEqual([]);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
