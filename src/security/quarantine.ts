import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { quarantineDirOf, type OrchestratorConfig } from '../config.js';
import { runCommand } from '../providers/exec.js';
import { GIT_SAFETY_ARGS, inspectionGitEnv, isSafeBranchName } from './gitIntegrity.js';

/**
 * Karantene ved sikkerhetsbrudd (S14). Før en agentgren slettes etter et scope-brudd, lagres
 * commitene som en git bundle (`<base>..<gren>`) i karantenekatalogen. Bundelen kan
 * undersøkes uten å røre repoet:
 *
 *   git bundle verify <fil>         # i et repo som har basen
 *   git fetch <fil> <gren>:quarantine/<gren>
 *
 * Feiler bundelen, beholdes grenen i stedet (kalleren avgjør det).
 */

export class QuarantineError extends Error {
  /** `empty`: grenen har ingen commits utover basen, så det finnes ingenting å bevare. */
  constructor(
    message: string,
    readonly empty = false
  ) {
    super(message);
    this.name = 'QuarantineError';
  }
}

export interface QuarantineBundle {
  path: string;
  sha256: string;
  bytes: number;
  branch: string;
  head: string;
  base: string;
}

const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

async function git(config: OrchestratorConfig, args: string[], timeoutMs = 15_000) {
  return runCommand(['git', ...GIT_SAFETY_ARGS, ...args], {
    cwd: config.repoRoot,
    repoRoot: config.repoRoot,
    timeoutMs,
    env: inspectionGitEnv(),
    internalMutation: true,
  });
}

export async function createQuarantineBundle(
  config: OrchestratorConfig,
  opts: { taskId: string; attempt: number; branch: string; baseSha: string }
): Promise<QuarantineBundle> {
  const { taskId, attempt, branch, baseSha } = opts;
  if (!SAFE_ID_RE.test(taskId)) throw new QuarantineError(`Ugyldig oppgave-id: ${taskId}`);
  if (!isSafeBranchName(branch)) throw new QuarantineError(`Ugyldig grennavn: ${branch}`);
  if (!SHA_RE.test(baseSha)) throw new QuarantineError(`Ugyldig base-commit: ${baseSha}`);

  const rev = await git(config, [
    'rev-parse',
    '--verify',
    '--quiet',
    `refs/heads/${branch}^{commit}`,
  ]);
  const head = rev.stdout.trim();
  if (!rev.ok || !SHA_RE.test(head)) {
    throw new QuarantineError(`Grenen ${branch} finnes ikke.`);
  }
  if (head === baseSha) {
    throw new QuarantineError(`Grenen ${branch} har ingen commits utover basen ${baseSha}.`, true);
  }

  const dir = quarantineDirOf(config);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = resolve(dir, `${taskId}-attempt-${attempt}-${head.slice(0, 12)}.bundle`);
  const res = await git(
    config,
    ['bundle', 'create', path, `refs/heads/${branch}`, `^${baseSha}`],
    120_000
  );
  if (!res.ok || !existsSync(path)) {
    throw new QuarantineError(
      `git bundle create feilet (exit ${res.exitCode ?? 'n/a'}): ${res.stderr.trim().slice(0, 300)}`
    );
  }
  chmodSync(path, 0o600);
  const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex');
  return { path, sha256, bytes: statSync(path).size, branch, head, base: baseSha };
}
