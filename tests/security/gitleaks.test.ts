import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  GitleaksError,
  gitleaksBin,
  gitleaksMode,
  inspectGitleaks,
  scanTextWithGitleaks,
} from '../../src/security/gitleaks.js';
import {
  assertBranchFreeOfSecrets,
  SecretsDetectedError,
} from '../../src/orchestrator/secretGate.js';
import { ScopeInspectionError } from '../../src/security/scope.js';

/**
 * gitleaks-laget i hemmelighetsporten. En falsk binær (sh-skript) dekker all logikk rundt
 * kallet. Med NOKTO_GITLEAKS_TEST_BIN satt til en ekte gitleaks kjøres også testene mot
 * den (CI-jobben `security` laster ned en låst versjon).
 */

let dir: string;
const env = (extra: Record<string, string>): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  ...extra,
});

/** Lager en falsk gitleaks som logger argv og stdin, skriver `stdout` og avslutter med `exit`. */
function fakeGitleaks(name: string, stdout: string, exit: number): string {
  const bin = resolve(dir, name);
  const log = resolve(dir, `${name}.args`);
  const input = resolve(dir, `${name}.stdin`);
  const out = resolve(dir, `${name}.out`);
  writeFileSync(out, stdout);
  writeFileSync(
    bin,
    [
      '#!/bin/sh',
      `printf '%s\\n' "$@" > '${log}'`,
      `if [ "$1" = "version" ]; then echo 8.0.0-fake; exit 0; fi`,
      `cat > '${input}'`,
      `cat '${out}'`,
      `exit ${exit}`,
      '',
    ].join('\n')
  );
  chmodSync(bin, 0o755);
  return bin;
}

function readArgs(name: string): string[] {
  return readFileSync(resolve(dir, `${name}.args`), 'utf8')
    .trim()
    .split('\n');
}

/** Et tilfeldig GitHub-token. Bygges ved kjøring, så ingen hemmelighet står i kildekoden. */
function randomGithubToken(): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = randomBytes(36);
  return 'gh' + 'p_' + Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

beforeAll(() => {
  dir = mkdtempSync(resolve(tmpdir(), 'nokto-gitleaks-test-'));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('gitleaksMode og gitleaksBin', () => {
  it('auto er standard; off, auto og required godtas; annet avvises', () => {
    expect(gitleaksMode({})).toBe('auto');
    expect(gitleaksMode({ AGENT_GITLEAKS: ' Required ' })).toBe('required');
    expect(gitleaksMode({ AGENT_GITLEAKS: 'off' })).toBe('off');
    expect(() => gitleaksMode({ AGENT_GITLEAKS: 'ja' })).toThrow(GitleaksError);
  });

  it('binæren er gitleaks fra PATH, eller AGENT_GITLEAKS_BIN', () => {
    expect(gitleaksBin({})).toBe('gitleaks');
    expect(gitleaksBin({ AGENT_GITLEAKS_BIN: '  ' })).toBe('gitleaks');
    expect(gitleaksBin({ AGENT_GITLEAKS_BIN: '/opt/gitleaks' })).toBe('/opt/gitleaks');
  });
});

describe('scanTextWithGitleaks (falsk binær)', () => {
  it('off: kjører ingenting', async () => {
    const bin = fakeGitleaks('off', '[]', 0);
    const res = await scanTextWithGitleaks(
      'x',
      env({ AGENT_GITLEAKS: 'off', AGENT_GITLEAKS_BIN: bin })
    );
    expect(res.status).toBe('skipped');
    expect(() => readArgs('off')).toThrow();
  });

  it('auto uten binær: hoppes over', async () => {
    const res = await scanTextWithGitleaks(
      'x',
      env({ AGENT_GITLEAKS_BIN: resolve(dir, 'finnes-ikke') })
    );
    expect(res).toMatchObject({ status: 'skipped', detail: 'gitleaks ikke installert' });
  });

  it('required uten binær: stopper', async () => {
    await expect(
      scanTextWithGitleaks(
        'x',
        env({ AGENT_GITLEAKS: 'required', AGENT_GITLEAKS_BIN: resolve(dir, 'finnes-ikke') })
      )
    ).rejects.toThrow(/påkrevd/);
  });

  it('rent resultat: teksten går på stdin, med låste flagg og egen konfig', async () => {
    const bin = fakeGitleaks('clean', '[]', 0);
    const text = 'linje 1\nlinje 2\n'.repeat(1000);
    const res = await scanTextWithGitleaks(text, env({ AGENT_GITLEAKS_BIN: bin }));
    expect(res).toEqual({ status: 'clean', ruleIds: [], detail: 'ingen funn' });
    expect(readFileSync(resolve(dir, 'clean.stdin'), 'utf8')).toBe(text);
    const args = readArgs('clean');
    expect(args[0]).toBe('stdin');
    for (const flag of ['--redact', '--ignore-gitleaks-allow', '--no-banner']) {
      expect(args).toContain(flag);
    }
    expect(args[args.indexOf('--exit-code') + 1]).toBe('2');
    expect(args[args.indexOf('--report-path') + 1]).toBe('-');
    expect(args[args.indexOf('--config') + 1]).toMatch(/nokto-gitleaks-.*\/gitleaks\.toml$/);
  });

  it('funn: regel-id-ene returneres unike og sortert, uten verdier', async () => {
    const report = JSON.stringify([
      { RuleID: 'github-pat', Secret: 'REDACTED' },
      { RuleID: 'aws-access-token', Secret: 'REDACTED' },
      { RuleID: 'github-pat', Secret: 'REDACTED' },
      { Secret: 'REDACTED' },
    ]);
    const bin = fakeGitleaks('leaks', report, 2);
    const res = await scanTextWithGitleaks('x', env({ AGENT_GITLEAKS_BIN: bin }));
    expect(res).toEqual({
      status: 'findings',
      ruleIds: ['aws-access-token', 'github-pat', 'ukjent-regel'],
      detail: '4 funn',
    });
  });

  it.each([
    ['feil-exit', '[]', 1, /feilet \(exit 1/],
    ['tom-ved-funn', '[]', 2, /rapporten er tom/],
    ['ikke-json', 'ikke json', 0, /tolkes som JSON/],
    ['ikke-liste', '{"a":1}', 0, /ikke en liste/],
  ])('fail closed: %s', async (name, stdout, exit, msg) => {
    const bin = fakeGitleaks(name, stdout, exit);
    await expect(scanTextWithGitleaks('x', env({ AGENT_GITLEAKS_BIN: bin }))).rejects.toThrow(msg);
  });

  it('inspectGitleaks: versjon, modus og manglende binær', async () => {
    const bin = fakeGitleaks('version', '', 0);
    expect(await inspectGitleaks(env({ AGENT_GITLEAKS_BIN: bin }))).toMatchObject({
      mode: 'auto',
      available: true,
      version: '8.0.0-fake',
    });
    const missing = await inspectGitleaks(
      env({ AGENT_GITLEAKS: 'required', AGENT_GITLEAKS_BIN: resolve(dir, 'finnes-ikke') })
    );
    expect(missing).toMatchObject({ mode: 'required', available: false, version: null });
    expect(missing.detail).toMatch(/påkrevd/);
    expect((await inspectGitleaks(env({ AGENT_GITLEAKS: 'x' }))).mode).toBe('ugyldig');
  });
});

const realBin = process.env.NOKTO_GITLEAKS_TEST_BIN?.trim();

describe.skipIf(!realBin)('scanTextWithGitleaks (ekte gitleaks)', () => {
  const realEnv = () => env({ AGENT_GITLEAKS: 'required', AGENT_GITLEAKS_BIN: realBin ?? '' });

  it('finner et tilfeldig GitHub-token', async () => {
    const res = await scanTextWithGitleaks(`const t = "${randomGithubToken()}";\n`, realEnv());
    expect(res.status).toBe('findings');
    expect(res.ruleIds).toContain('github-pat');
  });

  it('en gitleaks:allow-kommentar fra agenten demper ingenting', async () => {
    const res = await scanTextWithGitleaks(
      `const t = "${randomGithubToken()}"; // gitleaks:allow\n`,
      realEnv()
    );
    expect(res.ruleIds).toContain('github-pat');
  });

  it('ren tekst gir clean', async () => {
    const res = await scanTextWithGitleaks('export const a = 1;\n', realEnv());
    expect(res.status).toBe('clean');
  });

  it('inspectGitleaks finner versjonen', async () => {
    const status = await inspectGitleaks(realEnv());
    expect(status.available).toBe(true);
    expect(status.version).toMatch(/\d+\.\d+\.\d+/);
  });
});

describe('assertBranchFreeOfSecrets med gitleaks (ekte git)', () => {
  let repo: string;
  let base: string;
  let head: string;
  const saved = { mode: process.env.AGENT_GITLEAKS, bin: process.env.AGENT_GITLEAKS_BIN };
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@test.local',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@test.local',
  };
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: gitEnv }).trim();

  beforeAll(() => {
    repo = mkdtempSync(resolve(tmpdir(), 'nokto-gitleaks-repo-'));
    git('init', '-q', '--initial-branch=main');
    writeFileSync(resolve(repo, 'a.ts'), 'export const a = 1;\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'første');
    base = git('rev-parse', 'HEAD');
    writeFileSync(resolve(repo, 'a.ts'), 'export const a = 2;\n');
    git('commit', '-q', '-am', 'andre');
    head = git('rev-parse', 'HEAD');
  });

  afterEach(() => {
    if (saved.mode === undefined) delete process.env.AGENT_GITLEAKS;
    else process.env.AGENT_GITLEAKS = saved.mode;
    if (saved.bin === undefined) delete process.env.AGENT_GITLEAKS_BIN;
    else process.env.AGENT_GITLEAKS_BIN = saved.bin;
  });

  afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it('rapporterer gitleaks-status når grenen er ren', async () => {
    process.env.AGENT_GITLEAKS_BIN = fakeGitleaks('gate-clean', '[]', 0);
    const report = await assertBranchFreeOfSecrets(repo, base, head, 'before_review');
    expect(report).toEqual({ gitleaks: 'clean' });
    // gitleaks får hele git log -p: melding og patch.
    const scanned = readFileSync(resolve(dir, 'gate-clean.stdin'), 'utf8');
    expect(scanned).toContain('andre');
    expect(scanned).toContain('+export const a = 2;');
  });

  it('funn fra gitleaks stopper med SecretsDetectedError og regelnavn, aldri verdien', async () => {
    process.env.AGENT_GITLEAKS_BIN = fakeGitleaks(
      'gate-leak',
      JSON.stringify([{ RuleID: 'generic-api-key', Secret: 'REDACTED' }]),
      2
    );
    const err = await assertBranchFreeOfSecrets(repo, base, head, 'before_push').catch(
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(SecretsDetectedError);
    expect((err as InstanceType<typeof SecretsDetectedError>).patterns).toEqual([
      'gitleaks:generic-api-key',
    ]);
    expect((err as Error).message).toMatch(/før push/);
  });

  it('en gitleaks som feiler, gir ScopeInspectionError (fail closed)', async () => {
    process.env.AGENT_GITLEAKS_BIN = fakeGitleaks('gate-broken', '', 1);
    await expect(
      assertBranchFreeOfSecrets(repo, base, head, 'before_review')
    ).rejects.toBeInstanceOf(ScopeInspectionError);
  });

  it('ugyldig AGENT_GITLEAKS gir ScopeInspectionError', async () => {
    process.env.AGENT_GITLEAKS = 'kanskje';
    await expect(
      assertBranchFreeOfSecrets(repo, base, head, 'before_review')
    ).rejects.toBeInstanceOf(ScopeInspectionError);
  });

  it('off: bare egne mønstre, status skipped', async () => {
    process.env.AGENT_GITLEAKS = 'off';
    expect(await assertBranchFreeOfSecrets(repo, base, head, 'before_review')).toEqual({
      gitleaks: 'skipped',
    });
  });
});
