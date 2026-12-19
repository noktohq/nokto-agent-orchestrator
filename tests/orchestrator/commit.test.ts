import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  commitImplementation,
  commitMessage,
  DEFAULT_COMMIT_EMAIL,
  DEFAULT_COMMIT_NAME,
} from '../../src/orchestrator/commit.js';
import { GitIntegrityError } from '../../src/security/gitIntegrity.js';
import type { OrchestratorConfig } from '../../src/config.js';
import type { TaskContract } from '../../src/types.js';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Oppsett',
  GIT_AUTHOR_EMAIL: 'oppsett@test.local',
  GIT_COMMITTER_NAME: 'Oppsett',
  GIT_COMMITTER_EMAIL: 'oppsett@test.local',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV }).trim();
}

const contract = {
  id: 'commit-test',
  title: 'Legg til modul\nmed linjeskift i tittelen',
} as TaskContract;

describe('commitImplementation (ekte git)', () => {
  let dir: string;
  let repo: string;
  let wt: string;
  let config: OrchestratorConfig;
  let baseSha: string;

  beforeEach(() => {
    dir = mkdtempSync(resolve(tmpdir(), 'nokto-commit-'));
    repo = resolve(dir, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '--initial-branch=main');
    writeFileSync(resolve(repo, 'a.txt'), 'a\n');
    writeFileSync(resolve(repo, '.gitignore'), 'ignored/\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'base');
    baseSha = git(repo, 'rev-parse', 'HEAD');
    wt = resolve(dir, 'wt');
    git(repo, 'worktree', 'add', '-b', 'agent/commit-test-1', wt, baseSha);
    config = { repoRoot: repo } as OrchestratorConfig;
  });

  afterEach(() => {
    delete process.env.AGENT_COMMIT_NAME;
    delete process.env.AGENT_COMMIT_EMAIL;
    rmSync(dir, { recursive: true, force: true });
  });

  const handle = (): { path: string; branch: string; baseSha: string } => ({
    path: wt,
    branch: 'agent/commit-test-1',
    baseSha,
  });

  it('committer endrede og nye filer med fast identitet, men ikke ignorerte filer', async () => {
    writeFileSync(resolve(wt, 'a.txt'), 'endret\n');
    mkdirSync(resolve(wt, 'src'));
    writeFileSync(resolve(wt, 'src', 'ny.ts'), 'export {};\n');
    mkdirSync(resolve(wt, 'ignored'));
    writeFileSync(resolve(wt, 'ignored', 'x'), 'x\n');

    const out = await commitImplementation(config, contract, handle(), 1, 'codex');

    expect(out.committed).toBe(true);
    expect(out.headSha).toBe(git(wt, 'rev-parse', 'HEAD'));
    expect(git(wt, 'rev-parse', 'HEAD^')).toBe(baseSha);
    expect(git(wt, 'diff', '--name-only', baseSha, 'HEAD').split('\n').sort()).toEqual([
      'a.txt',
      'src/ny.ts',
    ]);
    expect(git(wt, 'log', '-1', '--format=%an <%ae>|%cn <%ce>')).toBe(
      `${DEFAULT_COMMIT_NAME} <${DEFAULT_COMMIT_EMAIL}>|${DEFAULT_COMMIT_NAME} <${DEFAULT_COMMIT_EMAIL}>`
    );
    expect(git(wt, 'log', '-1', '--format=%s')).toBe('commit-test: Legg til modul');
    expect(git(wt, 'status', '--porcelain')).toBe('');
  });

  it('uten endringer: ingen commit, HEAD er basen', async () => {
    const out = await commitImplementation(config, contract, handle(), 1, 'claude');
    expect(out).toEqual({ committed: false, headSha: baseSha });
  });

  it('kjører ikke hooks og signerer ikke, selv om repoets konfig ber om det', async () => {
    const hooks = resolve(repo, '.git', 'hooks');
    const marker = resolve(dir, 'hook-kjorte');
    writeFileSync(resolve(hooks, 'pre-commit'), `#!/bin/sh\ntouch ${marker}\nexit 1\n`);
    chmodSync(resolve(hooks, 'pre-commit'), 0o755);
    git(repo, 'config', 'commit.gpgsign', 'true');
    git(repo, 'config', 'gpg.program', '/bin/false');
    writeFileSync(resolve(wt, 'b.txt'), 'b\n');

    const out = await commitImplementation(config, contract, handle(), 2, 'claude');

    expect(out.committed).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  it('AGENT_COMMIT_NAME/EMAIL overstyrer identiteten; ugyldige verdier avvises', async () => {
    process.env.AGENT_COMMIT_NAME = 'Nokto Bot';
    process.env.AGENT_COMMIT_EMAIL = 'bot@example.test';
    writeFileSync(resolve(wt, 'c.txt'), 'c\n');
    await commitImplementation(config, contract, handle(), 1, 'claude');
    expect(git(wt, 'log', '-1', '--format=%an <%ae>')).toBe('Nokto Bot <bot@example.test>');

    process.env.AGENT_COMMIT_EMAIL = 'ikke en adresse';
    await expect(
      commitImplementation(config, contract, handle(), 1, 'claude')
    ).rejects.toBeInstanceOf(GitIntegrityError);
  });

  it('meldingen sier hvem som implementerte og at orkestratoren committet', () => {
    expect(commitMessage(contract, 3, 'codex')).toBe(
      'commit-test: Legg til modul\n\nImplementert av codex (forsøk 3). Committet av orkestratoren.\n'
    );
  });
});
