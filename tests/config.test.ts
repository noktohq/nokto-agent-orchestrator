import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { relative, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigError, DEFAULT_GEMINI_MODEL, loadConfig, resetConfigCache } from '../src/config.js';

const KEYS = [
  'AGENT_ORCH_REPO_ROOT',
  'AGENT_ORCH_STATE_DIR',
  'AGENT_ORCH_AUDIT_DIR',
  'AGENT_ORCH_WORKTREE_DIR',
  'GEMINI_MODEL',
  'AGENT_CODEX_PRICE_USD_PER_MTOK',
  'AGENT_GEMINI_PRICE_USD_PER_MTOK',
] as const;

describe('loadConfig', () => {
  let dir: string;
  const saved: Partial<Record<(typeof KEYS)[number], string | undefined>> = {};

  beforeEach(() => {
    dir = mkdtempSync(resolve(tmpdir(), 'nokto-config-'));
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    process.env.AGENT_ORCH_STATE_DIR = resolve(dir, 'state');
    process.env.AGENT_ORCH_AUDIT_DIR = resolve(dir, 'audit');
    process.env.AGENT_ORCH_WORKTREE_DIR = resolve(dir, 'worktrees');
    resetConfigCache();
  });

  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    resetConfigCache();
    rmSync(dir, { recursive: true, force: true });
  });

  it('T16: krever AGENT_ORCH_REPO_ROOT; pakkens egen rot er ikke standard', () => {
    expect(() => loadConfig()).toThrow(ConfigError);
    expect(() => loadConfig()).toThrow(/AGENT_ORCH_REPO_ROOT er ikke satt/);
  });

  it('T16: en tom verdi regnes som ikke satt', () => {
    process.env.AGENT_ORCH_REPO_ROOT = '   ';
    expect(() => loadConfig()).toThrow(/AGENT_ORCH_REPO_ROOT er ikke satt/);
  });

  it('avviser en katalog uten .git', () => {
    process.env.AGENT_ORCH_REPO_ROOT = dir;
    expect(() => loadConfig()).toThrow(/ikke roten av et git-repo/);
  });

  it('godtar et git-repo og gjør stien absolutt', () => {
    const repo = resolve(dir, 'repo');
    mkdirSync(resolve(repo, '.git'), { recursive: true });
    process.env.AGENT_ORCH_REPO_ROOT = relative(process.cwd(), repo);
    expect(process.env.AGENT_ORCH_REPO_ROOT.startsWith('/')).toBe(false);
    expect(loadConfig().repoRoot).toBe(repo);
  });

  it('P1-2: prisene er operatørens; uten variabel er prisen ukjent, og en ugyldig stopper', () => {
    mkdirSync(resolve(dir, '.git'));
    process.env.AGENT_ORCH_REPO_ROOT = dir;
    expect(loadConfig().codexPrice).toBeUndefined();
    expect(loadConfig().geminiPrice).toBeUndefined();

    resetConfigCache();
    process.env.AGENT_CODEX_PRICE_USD_PER_MTOK = 'input=2,output=8,cached=0.5';
    process.env.AGENT_GEMINI_PRICE_USD_PER_MTOK = 'input=1,output=4';
    expect(loadConfig().codexPrice).toEqual({ input: 2, output: 8, cached: 0.5 });
    expect(loadConfig().geminiPrice).toEqual({ input: 1, output: 4, cached: 1 });

    resetConfigCache();
    process.env.AGENT_CODEX_PRICE_USD_PER_MTOK = 'input=2';
    expect(() => loadConfig()).toThrow(ConfigError);
    expect(() => loadConfig()).toThrow(/AGENT_CODEX_PRICE_USD_PER_MTOK/);
  });

  it('T10: Gemini-standarden er gemini-3.6-flash og kan overstyres', () => {
    const repo = resolve(dir, 'repo');
    mkdirSync(resolve(repo, '.git'), { recursive: true });
    process.env.AGENT_ORCH_REPO_ROOT = repo;
    expect(DEFAULT_GEMINI_MODEL).toBe('gemini-3.6-flash');
    expect(loadConfig().geminiModel).toBe('gemini-3.6-flash');
    resetConfigCache();
    process.env.GEMINI_MODEL = 'gemini-annen-modell';
    expect(loadConfig().geminiModel).toBe('gemini-annen-modell');
  });
});
