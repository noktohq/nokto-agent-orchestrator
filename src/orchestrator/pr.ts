import { runCommand } from '../providers/exec.js';
import {
  addLabelsToIssue,
  createPullRequest,
  ensureLabelExists,
  resolveRepoRef,
} from '../providers/github.js';
import {
  assertBaseOnRemote,
  assertGitConfigUnchanged,
  GIT_SAFETY_ARGS,
  remoteGitEnv,
} from '../security/gitIntegrity.js';
import { resolvePushPolicy } from '../security/pushPolicy.js';
import { assertDiffWithinScope } from '../security/scope.js';
import { assertBranchFreeOfSecrets, assertTextFreeOfSecrets } from './secretGate.js';
import type { OrchestratorConfig } from '../config.js';
import type { ReviewResult, TaskContract, TaskPlan, VerifyResult } from '../types.js';
import type { WorktreeHandle } from './worktree.js';

export class PushBlockedError extends Error {}

const ORCHESTRATOR_LABEL = 'agent-orchestrator';
const ORCHESTRATOR_LABEL_COLOR = '5319e7';

function formatReview(title: string, review: ReviewResult | null): string {
  if (!review) return `### ${title}\nIkke kjørt.`;
  const findings =
    review.findings.length === 0
      ? '- Ingen funn.'
      : review.findings
          .map((f) => `- **${f.severity}** ${f.file ? `\`${f.file}\`: ` : ''}${f.summary}`)
          .join('\n');
  return `### ${title} (${review.reviewer})\nGodkjent: ${review.approved ? 'ja' : 'nei'}\n\n${findings}`;
}

function formatVerify(verify: VerifyResult): string {
  const rows = verify.commands
    .map(
      (c) =>
        `| \`${c.command}\` | ${c.passed ? '✅' : '❌'} | ${c.exitCode ?? 'n/a'} | ${c.durationMs} ms |`
    )
    .join('\n');
  return [
    '### Verifisering',
    `Samlet: ${verify.passed ? '✅ bestått' : '❌ feilet'}`,
    '',
    '| Kommando | Status | Exit | Tid |',
    '|---|---|---|---|',
    rows,
  ].join('\n');
}

function buildPrBody(
  contract: TaskContract,
  plan: TaskPlan,
  review: ReviewResult,
  secondaryReview: ReviewResult | null,
  verify: VerifyResult
): string {
  return [
    `## Mål\n${contract.goal}`,
    `## Plan\n${plan.summary}\n\n${plan.steps.map((s) => `${s.order}. ${s.description}`).join('\n')}`,
    plan.risks.length > 0
      ? `## Kjente risikoer\n${plan.risks.map((r) => `- ${r}`).join('\n')}`
      : '',
    `## Akseptansekriterier\n${contract.acceptanceCriteria.map((a) => `- [x] ${a}`).join('\n')}`,
    formatReview('Kodegjennomgang', review),
    formatReview('Sekundær kontroll', secondaryReview),
    formatVerify(verify),
    `## Sikkerhet\nNettodiffen og hver commit er sjekket mot oppgavens scope (allowedPaths/disallowedPaths, hard-blokkerte og beskyttede stier, uforanderlige filer, symlenker, submoduler, merges). Hver commit (patch, melding og forfatter) er skannet for hemmeligheter før gjennomgang og rett før push, og PR-teksten før opprettelse — ingen funn. Base-commiten er bekreftet i remote-grenen. Kommandokjøring gikk gjennom allowlist og worktree-isolasjon.`,
    `---\nOpprettet automatisk av nokto-agent-orchestrator (oppgave-id: \`${contract.id}\`). Ingen automatisk merge.`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export interface CreateTaskPrOptions {
  /**
   * Fingeravtrykk av git-konfigurasjonen tatt før agenten kjørte (gitConfigDigest).
   * Settes det, stopper pushen hvis konfigurasjonen er endret siden.
   */
  gitConfigDigest?: string;
}

export interface CreateTaskPrResult {
  number: number;
  url: string;
  htmlUrl: string;
}

/**
 * Steg 10 — push branch og opprett pull request med full rapport. Rett før push:
 *
 * 1. scope-vakten (assertDiffWithinScope) sjekker nettodiffen og hver commit,
 * 2. git-konfigurasjonen må være uendret siden før agenten kjørte (når oppgitt),
 * 3. base-commiten må finnes i remote-grenen (hentet med orkestratorens egen refspec),
 *    så pushen ikke tar med commits vakten ikke har sett,
 * 4. hver commit som pushes (patch, melding, forfatter) skannes for hemmeligheter,
 * 5. PR-tittel, -tekst og etiketter skannes for hemmeligheter.
 *
 * Alle blokkerer hardt. Pushen sender nøyaktig den sjekkede commiten til
 * `refs/heads/<agentgren>`, med hooks av og push-policyen håndhevet. Oppretter ALDRI
 * PR med auto-merge — det er opp til et menneske.
 */
export async function createTaskPullRequest(
  config: OrchestratorConfig,
  contract: TaskContract,
  plan: TaskPlan,
  review: ReviewResult,
  secondaryReview: ReviewResult | null,
  verify: VerifyResult,
  worktree: WorktreeHandle,
  opts: CreateTaskPrOptions = {}
): Promise<CreateTaskPrResult> {
  // Kaster ScopeViolationError/ScopeInspectionError — da pushes ingenting.
  const scope = await assertDiffWithinScope(config, contract, worktree);

  // Kaster GitIntegrityError.
  if (opts.gitConfigDigest !== undefined) {
    await assertGitConfigUnchanged(config, opts.gitConfigDigest);
  }
  await assertBaseOnRemote(config, contract.id, contract.git.baseBranch, scope.baseSha);

  // Kaster SecretsDetectedError (ingenting pushes) eller ScopeInspectionError.
  await assertBranchFreeOfSecrets(worktree.path, scope.baseSha, scope.headSha, 'before_push');

  const title = `[agent] ${contract.title}`;
  const body = buildPrBody(contract, plan, review, secondaryReview, verify);
  const labels = ['agent-generated', ...contract.metadata.labels];
  assertTextFreeOfSecrets(
    [title, body, labels.join(', ')].join('\n\n'),
    'PR-tittel, -tekst og etiketter',
    'pr_text'
  );

  const pushPolicy = await resolvePushPolicy(config, contract);

  // Eksplisitt <sjekket commit>:refs/heads/<gren>: en refspec uten mål kan omdirigeres av
  // remote.origin.push i git-konfigurasjonen, som agenten kan ha endret. Hooks er av, så
  // en pre-push- eller reference-transaction-hook fra agenten ikke kjøres med
  // orkestratorens tilganger.
  const pushRes = await runCommand(
    [
      'git',
      ...GIT_SAFETY_ARGS,
      'push',
      '--no-verify',
      'origin',
      `${scope.headSha}:refs/heads/${worktree.branch}`,
    ],
    {
      cwd: worktree.path,
      repoRoot: config.repoRoot,
      timeoutMs: 120_000,
      env: remoteGitEnv(),
      pushPolicy: {
        protectedBranches: pushPolicy.protectedBranches,
        branchPrefix: pushPolicy.branchPrefix,
      },
    }
  );
  if (!pushRes.ok) {
    throw new PushBlockedError(`git push feilet: ${pushRes.stderr.slice(0, 500)}`);
  }

  const ref = await resolveRepoRef(config);

  await ensureLabelExists(config, ref, ORCHESTRATOR_LABEL, ORCHESTRATOR_LABEL_COLOR).catch(
    () => undefined
  );

  const pr = await createPullRequest(config, ref, {
    title,
    head: worktree.branch,
    base: contract.git.baseBranch,
    body,
    draft: false,
  });

  await addLabelsToIssue(config, ref, pr.number, [ORCHESTRATOR_LABEL, ...labels]).catch(
    () => undefined
  );

  return pr;
}
