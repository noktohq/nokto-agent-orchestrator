import { runCommand } from '../providers/exec.js';
import { GIT_SAFETY_ARGS, inspectionGitEnv } from '../security/gitIntegrity.js';
import { ScopeInspectionError } from '../security/scope.js';
import { scanForSecrets, secretPatternNames } from '../security/secretScan.js';
import { FAITHFUL_DIFF_FLAGS } from './reviewer.js';

/**
 * Hemmelighetsporten: ingenting fra agentgrenen forlater maskinen før det er skannet.
 *
 * - `before_review`: hver commit i base..head (patch, commit-melding, forfatter og
 *   committer) skannes før diffen sendes til en gjennomgangsleverandør.
 * - `before_push`: samme skanning rett før push, mot commiten som faktisk pushes.
 * - `pr_text`: PR-tittel, -tekst og etiketter skannes før push og PR-opprettelse.
 *
 * Fail closed: git-feil, avkortet eller tom output gir ScopeInspectionError.
 */

export type SecretScanStage = 'before_review' | 'before_push' | 'pr_text';

/** Mulig hemmelighet funnet. Oppgaven stoppes, og ingenting sendes videre. */
export class SecretsDetectedError extends Error {
  constructor(
    message: string,
    readonly stage: SecretScanStage,
    /** Navn på mønstrene som traff. Aldri selve verdiene. */
    readonly patterns: readonly string[]
  ) {
    super(message);
    this.name = 'SecretsDetectedError';
  }
}

/** Format for hver commit: id, forfatter, committer og hele meldingen, deretter patchen. */
const COMMIT_FORMAT = '--format=commit %H%nAuthor: %an <%ae>%nCommitter: %cn <%ce>%n%n%B';

/**
 * Alle commits i base..head slik de pushes: metadata, melding og patch. En hemmelighet
 * som legges til i én commit og fjernes i en senere, er med.
 */
export async function readBranchForSecretScan(
  worktreePath: string,
  baseSha: string,
  headSha: string
): Promise<string> {
  const res = await runCommand(
    [
      'git',
      ...GIT_SAFETY_ARGS,
      'log',
      '-p',
      '--no-show-signature',
      COMMIT_FORMAT,
      ...FAITHFUL_DIFF_FLAGS,
      `${baseSha}..${headSha}`,
      '--',
    ],
    {
      cwd: worktreePath,
      repoRoot: worktreePath,
      timeoutMs: 60_000,
      readOnly: true,
      env: inspectionGitEnv(),
    }
  );
  if (!res.ok || res.timedOut) {
    throw new ScopeInspectionError(
      `git log -p for hemmelighetsskanning feilet: ${res.stderr.trim().slice(0, 300)}`
    );
  }
  if (res.stdoutTruncated === true) {
    throw new ScopeInspectionError(
      'Commitene er for store til å skannes fullstendig for hemmeligheter — stoppet.'
    );
  }
  if (res.stdout.trim() === '') {
    throw new ScopeInspectionError('Fant ingen commits å skanne for hemmeligheter — stoppet.');
  }
  return res.stdout;
}

function stageLabel(stage: SecretScanStage): string {
  switch (stage) {
    case 'before_review':
      return 'før gjennomgang';
    case 'before_push':
      return 'før push';
    case 'pr_text':
      return 'før opprettelse av PR';
  }
}

/** Kaster SecretsDetectedError dersom teksten inneholder noe som ligner en hemmelighet. */
export function assertTextFreeOfSecrets(text: string, what: string, stage: SecretScanStage): void {
  const patterns = secretPatternNames(scanForSecrets(text));
  if (patterns.length > 0) {
    throw new SecretsDetectedError(
      `Mulig hemmelighet funnet ${stageLabel(stage)} i ${what} (${patterns.join(', ')}). Ingenting er sendt videre.`,
      stage,
      patterns
    );
  }
}

/** Skanner hver commit i base..head. Kaster SecretsDetectedError eller ScopeInspectionError. */
export async function assertBranchFreeOfSecrets(
  worktreePath: string,
  baseSha: string,
  headSha: string,
  stage: Exclude<SecretScanStage, 'pr_text'>
): Promise<void> {
  const text = await readBranchForSecretScan(worktreePath, baseSha, headSha);
  assertTextFreeOfSecrets(text, 'agentgrenens commits (patch, melding eller forfatter)', stage);
}
