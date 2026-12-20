import { runCommand } from '../providers/exec.js';
import { GIT_SAFETY_ARGS, inspectionGitEnv } from '../security/gitIntegrity.js';
import { ScopeInspectionError } from '../security/scope.js';
import { scanForSecrets, secretPatternNames } from '../security/secretScan.js';
import { GitleaksError, scanTextWithGitleaks, type GitleaksScan } from '../security/gitleaks.js';
import { FAITHFUL_DIFF_FLAGS } from './reviewer.js';

/**
 * Hemmelighetsporten: ingenting fra agentgrenen forlater maskinen før det er skannet.
 *
 * - `before_review`: hver commit i base..head (patch, commit-melding, forfatter og
 *   committer) skannes før diffen sendes til en gjennomgangsleverandør.
 * - `before_push`: samme skanning rett før push, mot commiten som faktisk pushes.
 * - `pr_text`: PR-tittel, -tekst og etiketter skannes før push og PR-opprettelse.
 *
 * Hver skanning har to lag: orkestratorens egne mønstre (secretScan.ts) og gitleaks
 * (security/gitleaks.ts, styrt av AGENT_GITLEAKS). Treff i ett av dem stopper oppgaven.
 *
 * Fail closed: git-feil, avkortet eller tom output, og en gitleaks som feiler, gir
 * ScopeInspectionError.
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

export interface BranchSecretScanReport {
  gitleaks: GitleaksScan['status'];
}

/**
 * Skanner hver commit i base..head med begge lag. Kaster SecretsDetectedError eller
 * ScopeInspectionError. Funn fra gitleaks rapporteres som `gitleaks:<regel-id>`.
 */
export async function assertBranchFreeOfSecrets(
  worktreePath: string,
  baseSha: string,
  headSha: string,
  stage: Exclude<SecretScanStage, 'pr_text'>
): Promise<BranchSecretScanReport> {
  const what = 'agentgrenens commits (patch, melding eller forfatter)';
  const text = await readBranchForSecretScan(worktreePath, baseSha, headSha);
  assertTextFreeOfSecrets(text, what, stage);
  let scan: GitleaksScan;
  try {
    scan = await scanTextWithGitleaks(text);
  } catch (err) {
    if (err instanceof GitleaksError) throw new ScopeInspectionError(err.message);
    throw err;
  }
  if (scan.status === 'findings') {
    const patterns = scan.ruleIds.map((id) => `gitleaks:${id}`);
    throw new SecretsDetectedError(
      `Mulig hemmelighet funnet ${stageLabel(stage)} i ${what} (${patterns.join(', ')}). Ingenting er sendt videre.`,
      stage,
      patterns
    );
  }
  return { gitleaks: scan.status };
}
