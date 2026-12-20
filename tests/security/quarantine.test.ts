import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { quarantineDirOf, type OrchestratorConfig } from '../../src/config.js';
import { assertCommandAllowed, CommandNotAllowedError } from '../../src/security/allowlist.js';
import { createQuarantineBundle, QuarantineError } from '../../src/security/quarantine.js';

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

describe('createQuarantineBundle (ekte git)', () => {
  let root: string;
  let repo: string;
  let base: string;
  let config: OrchestratorConfig;

  beforeEach(() => {
    root = mkdtempSync(resolve(tmpdir(), 'nokto-qb-'));
    repo = resolve(root, 'repo');
    git(root, 'init', '-q', '--initial-branch=main', repo);
    writeFileSync(resolve(repo, 'a.txt'), '1\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'base');
    base = git(repo, 'rev-parse', 'HEAD').trim();
    git(repo, 'branch', 'agent/t-1');
    config = { repoRoot: repo, auditDir: resolve(root, 'audit') } as unknown as OrchestratorConfig;
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function commitOnBranch(): string {
    git(repo, 'checkout', '-q', 'agent/t-1');
    writeFileSync(resolve(repo, 'b.txt'), '2\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'agent');
    git(repo, 'checkout', '-q', 'main');
    return git(repo, 'rev-parse', 'agent/t-1').trim();
  }

  it('lager en gyldig bundle med grenens commits, privat og med riktig SHA-256', async () => {
    const head = commitOnBranch();
    const b = await createQuarantineBundle(config, {
      taskId: 'task-q',
      attempt: 2,
      branch: 'agent/t-1',
      baseSha: base,
    });
    expect(b.path).toBe(
      resolve(root, 'audit', 'quarantine', `task-q-attempt-2-${head.slice(0, 12)}.bundle`)
    );
    expect(b).toMatchObject({ head, base, branch: 'agent/t-1' });
    expect(b.sha256).toBe(createHash('sha256').update(readFileSync(b.path)).digest('hex'));
    expect(statSync(b.path).mode & 0o777).toBe(0o600);
    expect(git(repo, 'bundle', 'list-heads', b.path)).toContain(`${head} refs/heads/agent/t-1`);
    git(repo, 'bundle', 'verify', '-q', b.path);
  });

  it('AGENT_ORCH_QUARANTINE_DIR (quarantineDir) overstyrer katalogen', async () => {
    commitOnBranch();
    const custom = { ...config, quarantineDir: resolve(root, 'evidence') };
    expect(quarantineDirOf(custom)).toBe(resolve(root, 'evidence'));
    const b = await createQuarantineBundle(custom, {
      taskId: 'task-q',
      attempt: 1,
      branch: 'agent/t-1',
      baseSha: base,
    });
    expect(b.path.startsWith(resolve(root, 'evidence'))).toBe(true);
  });

  it('en gren uten commits utover basen gir QuarantineError med empty', async () => {
    const err = await createQuarantineBundle(config, {
      taskId: 'task-q',
      attempt: 1,
      branch: 'agent/t-1',
      baseSha: base,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(QuarantineError);
    expect((err as QuarantineError).empty).toBe(true);
  });

  it('avviser ugyldig id, gren og base, og en gren som ikke finnes', async () => {
    const ok = { taskId: 'task-q', attempt: 1, branch: 'agent/t-1', baseSha: base };
    await expect(createQuarantineBundle(config, { ...ok, taskId: '../x' })).rejects.toThrow(
      QuarantineError
    );
    await expect(createQuarantineBundle(config, { ...ok, branch: 'a..b' })).rejects.toThrow(
      QuarantineError
    );
    await expect(createQuarantineBundle(config, { ...ok, baseSha: 'HEAD~1' })).rejects.toThrow(
      QuarantineError
    );
    await expect(
      createQuarantineBundle(config, { ...ok, branch: 'agent/finnes-ikke' })
    ).rejects.toThrow(/finnes ikke/);
  });
});

describe('allowlist: git bundle i repo-roten', () => {
  const ctx = { cwd: '/repo', repoRoot: '/repo' };

  it('bare `bundle create` og bare for orkestratorens egne kall', () => {
    const create = ['git', 'bundle', 'create', '/q/x.bundle', 'refs/heads/agent/x', '^abc'];
    expect(() => assertCommandAllowed(create, { ...ctx, internalMutation: true })).not.toThrow();
    expect(() => assertCommandAllowed(create, ctx)).toThrow(CommandNotAllowedError);
    expect(() =>
      assertCommandAllowed(['git', 'bundle', 'unbundle', '/q/x.bundle'], {
        ...ctx,
        internalMutation: true,
      })
    ).toThrow(CommandNotAllowedError);
  });
});
