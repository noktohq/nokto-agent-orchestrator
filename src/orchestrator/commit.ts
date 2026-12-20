import { runCommand } from '../providers/exec.js';
import { GIT_SAFETY_ARGS, GitIntegrityError, inspectionGitEnv } from '../security/gitIntegrity.js';
import type { OrchestratorConfig } from '../config.js';
import type { ProviderName, TaskContract } from '../types.js';
import type { WorktreeHandle } from './worktree.js';

/** Identiteten orkestratoren committer agentens endringer med. */
export const DEFAULT_COMMIT_NAME = 'nokto-agent';
export const DEFAULT_COMMIT_EMAIL = 'nokto-agent@noreply.invalid';

export interface CommitOutcome {
  /** Om det var endringer å committe. */
  committed: boolean;
  /** HEAD etter eventuell commit. */
  headSha: string;
}

function identity(env: NodeJS.ProcessEnv): { name: string; email: string } {
  const name = env.AGENT_COMMIT_NAME?.trim() || DEFAULT_COMMIT_NAME;
  const email = env.AGENT_COMMIT_EMAIL?.trim() || DEFAULT_COMMIT_EMAIL;
  if (/[<>\n\r\0]/.test(name) || /[<>\s\0]/.test(email) || !email.includes('@')) {
    throw new GitIntegrityError('Ugyldig AGENT_COMMIT_NAME/AGENT_COMMIT_EMAIL.');
  }
  return { name, email };
}

function firstLine(text: string, max: number): string {
  const line = (text.split('\n')[0] ?? '').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** Commit-melding: kort tittel fra kontrakten og hvem som implementerte. */
export function commitMessage(
  contract: TaskContract,
  attempt: number,
  implementer: ProviderName
): string {
  return [
    `${contract.id}: ${firstLine(contract.title, 60)}`,
    '',
    `Implementert av ${implementer} (forsøk ${attempt}). Committet av orkestratoren.`,
    '',
  ].join('\n');
}

/**
 * Committer alt implementereren har endret i worktreet (sporede endringer og nye filer som
 * ikke er ignorert). Agenten committer ikke selv: i sandboxen er git-katalogen
 * skrivebeskyttet, og prompten sier det.
 *
 * Git-kallene kjører med hooks og fsmonitor av, uten system-/global konfig, uten signering,
 * og med fast identitet. Kalleren må ha sjekket at repoets git-konfig er uendret
 * (`assertGitConfigUnchanged`) før denne kalles: `git add` kjører clean-filtre derfra.
 * Ingen endringer: ingen commit (scope-vakten avviser da en tom gren).
 *
 * @throws GitIntegrityError når et git-kall feiler.
 */
export async function commitImplementation(
  config: OrchestratorConfig,
  contract: TaskContract,
  worktree: WorktreeHandle,
  attempt: number,
  implementer: ProviderName
): Promise<CommitOutcome> {
  const { name, email } = identity(process.env);
  const env: NodeJS.ProcessEnv = {
    ...inspectionGitEnv(),
    GIT_AUTHOR_NAME: name,
    GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_NAME: name,
    GIT_COMMITTER_EMAIL: email,
  };
  const git = async (args: string[], what: string): Promise<string> => {
    const res = await runCommand(['git', ...GIT_SAFETY_ARGS, ...args], {
      cwd: worktree.path,
      repoRoot: config.repoRoot,
      timeoutMs: 120_000,
      env,
    });
    if (!res.ok) {
      throw new GitIntegrityError(
        `${what} feilet (exit ${res.exitCode ?? 'n/a'}): ${res.stderr.trim().slice(0, 300)}`
      );
    }
    return res.stdout;
  };

  const status = await git(
    ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'],
    'git status'
  );
  let committed = false;
  if (status !== '') {
    await git(['add', '--all', '--', '.'], 'git add');
    await git(
      [
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--no-verify',
        '--quiet',
        '-m',
        commitMessage(contract, attempt, implementer),
      ],
      'git commit'
    );
    committed = true;
  }
  const headSha = (await git(['rev-parse', '--verify', 'HEAD'], 'git rev-parse')).trim();
  return { committed, headSha };
}
