/**
 * P1-5: ende-til-ende-røyktest mot et testrepo med ekte agent-CLI-er og et lite budsjett.
 *
 *   tsx scripts/e2eSmoke.ts
 *
 * Kjører `nokto-agent run` (samme kode som CLI-en) på en liten, fast oppgave i en klon av
 * testrepoet, og sjekker resultatet mot GitHub: PR-en finnes, peker på agentgrenen, er
 * åpen og ikke flettet, og diffen er nøyaktig den ene filen oppgaven ba om. Til slutt lukkes
 * PR-en og agentgrenen slettes, med mindre E2E_KEEP_PR=1.
 *
 * Kjøres av .github/workflows/e2e-smoke.yml (ukentlig og manuelt). ADVARSEL: med ekte
 * CLI-er og nøkler gjør dette betalte modellkall, begrenset av E2E_MAX_COST_USD.
 *
 * Miljø:
 *   E2E_REPO_DIR              klon av testrepoet, med push-tilgang (påkrevd)
 *   E2E_REPO                  owner/name på GitHub (påkrevd)
 *   GITHUB_TOKEN              token med contents og pull requests (skriv) på testrepoet
 *   E2E_MAX_COST_USD          kostnadsgrense for oppgaven (standard 1)
 *   E2E_BASE_BRANCH           basegren (standard main)
 *   E2E_RUN_ID                id i oppgaven og filnavnet (standard tidsstempel)
 *   E2E_UNSAFE_HOST=1         kjør agentene på verten i stedet for i sandboxen
 *   E2E_ALLOW_UNPROTECTED_BASE=1  godta en basegren uten regelsett
 *   E2E_KEEP_PR=1             la PR-en og grenen stå
 *   GITHUB_API_BASE           standard https://api.github.com
 * Orkestratorens egne variabler (AGENT_*) sendes videre uendret.
 *
 * Testrepoet må ha `scripts/e2e-check.mjs` på basegrenen. Malen ligger i
 * e2e/test-repo/scripts/e2e-check.mjs.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCli, type CliIo } from '../src/cliProgram.js';
import { resetConfigCache } from '../src/config.js';

export class E2eSmokeError extends Error {}

export interface E2eSmokeOptions {
  repoDir: string;
  owner: string;
  repo: string;
  token: string;
  apiBase: string;
  baseBranch: string;
  runId: string;
  maxCostUsd: number;
  unsafeHost: boolean;
  allowUnprotectedBase: boolean;
  keepPr: boolean;
}

export interface E2eSmokeResult {
  taskId: string;
  prNumber: number;
  prUrl: string;
  branch: string;
  costUsd: number | null;
  cleanedUp: boolean;
}

/** Filen og innholdet oppgaven ber agenten lage. */
export function smokeTarget(runId: string): { path: string; content: string } {
  return { path: `e2e/smoke-${runId}.md`, content: `NOKTO E2E ${runId}\n` };
}

/** Oppgavekontrakten for røyktesten: én fil, én testkommando, ingen nye forsøk. */
export function smokeContract(opts: Pick<E2eSmokeOptions, 'runId' | 'baseBranch' | 'maxCostUsd'>) {
  const target = smokeTarget(opts.runId);
  return {
    id: `e2e-smoke-${opts.runId}`,
    title: `E2E-røyktest ${opts.runId}`,
    goal:
      `Lag filen ${target.path} med nøyaktig én linje: "${target.content.trim()}", ` +
      'avsluttet med linjeskift. Ikke endre noen andre filer.',
    scope: {
      description: 'Én ny Markdown-fil under e2e/.',
      allowedPaths: [target.path],
    },
    acceptanceCriteria: [
      `${target.path} finnes og inneholder nøyaktig "${target.content.trim()}" og et linjeskift.`,
      'Ingen andre filer er endret.',
    ],
    testRequirements: { commands: ['node scripts/e2e-check.mjs'] },
    constraints: {
      maxRetries: 0,
      timeoutMinutes: 15,
      maxCostUsd: opts.maxCostUsd,
      // Codex kan ikke skrive under Dockers standard seccomp-profil. Da implementerer Claude,
      // og Codex gir den uavhengige gjennomgangen, så begge kalles uansett.
      allowedImplementers: ['codex', 'claude'],
      reviewers: ['claude'],
      secondaryReviewers: ['codex'],
      requireIndependentReview: true,
    },
    git: { baseBranch: opts.baseBranch, branchPrefix: 'agent/' },
    metadata: { labels: ['e2e-smoke'] },
  };
}

function flag(env: NodeJS.ProcessEnv, name: string): boolean {
  return env[name] === '1';
}

export function optionsFromEnv(env: NodeJS.ProcessEnv = process.env): E2eSmokeOptions {
  const missing = ['E2E_REPO_DIR', 'E2E_REPO', 'GITHUB_TOKEN'].filter((n) => !env[n]);
  if (missing.length > 0) {
    throw new E2eSmokeError(`Mangler ${missing.join(', ')}.`);
  }
  const [owner, repo, ...rest] = (env.E2E_REPO ?? '').split('/');
  if (!owner || !repo || rest.length > 0) {
    throw new E2eSmokeError(`E2E_REPO må være owner/name, fikk "${env.E2E_REPO ?? ''}".`);
  }
  const maxCostUsd = Number(env.E2E_MAX_COST_USD ?? '1');
  if (!Number.isFinite(maxCostUsd) || maxCostUsd <= 0 || maxCostUsd > 5) {
    throw new E2eSmokeError('E2E_MAX_COST_USD må være et tall over 0 og høyst 5.');
  }
  const runId =
    env.E2E_RUN_ID ??
    new Date()
      .toISOString()
      .replace(/[^0-9]/g, '')
      .slice(0, 14);
  if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(runId)) {
    throw new E2eSmokeError(`E2E_RUN_ID "${runId}" er ugyldig (små bokstaver, tall, bindestrek).`);
  }
  return {
    repoDir: resolve(env.E2E_REPO_DIR ?? ''),
    owner,
    repo,
    token: env.GITHUB_TOKEN ?? '',
    apiBase: env.GITHUB_API_BASE ?? 'https://api.github.com',
    baseBranch: env.E2E_BASE_BRANCH ?? 'main',
    runId,
    maxCostUsd,
    unsafeHost: flag(env, 'E2E_UNSAFE_HOST'),
    allowUnprotectedBase: flag(env, 'E2E_ALLOW_UNPROTECTED_BASE'),
    keepPr: flag(env, 'E2E_KEEP_PR'),
  };
}

async function github(
  opts: E2eSmokeOptions,
  method: string,
  path: string,
  body?: unknown
): Promise<unknown> {
  const res = await fetch(`${opts.apiBase}/repos/${opts.owner}/${opts.repo}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${opts.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'nokto-agent-orchestrator-e2e',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new E2eSmokeError(`GitHub ${method} ${path} ga ${res.status}: ${text.slice(0, 300)}`);
  }
  return text === '' ? null : (JSON.parse(text) as unknown);
}

interface PullView {
  number: number;
  state: string;
  merged: boolean;
  draft: boolean;
  html_url: string;
  head: { ref: string };
  base: { ref: string };
}

interface PullFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
}

function check(condition: boolean, message: string): void {
  if (!condition) throw new E2eSmokeError(message);
}

/**
 * Kjører røyktesten. `log` får fremdrift og CLI-ens stderr; stdout fra CLI-en (JSON) leses
 * her og logges ikke i sin helhet.
 */
export async function runE2eSmoke(
  opts: E2eSmokeOptions,
  log: (line: string) => void = (line) => process.stderr.write(`${line}\n`)
): Promise<E2eSmokeResult> {
  check(
    existsSync(resolve(opts.repoDir, 'scripts', 'e2e-check.mjs')),
    `Testrepoet mangler scripts/e2e-check.mjs (mal: e2e/test-repo/scripts/e2e-check.mjs).`
  );
  const contract = smokeContract(opts);
  const target = smokeTarget(opts.runId);
  const work = mkdtempSync(resolve(tmpdir(), 'nokto-e2e-'));
  const contractFile = resolve(work, 'task.json');
  writeFileSync(contractFile, JSON.stringify(contract, null, 2));

  const restore = { ...process.env };
  process.env.AGENT_ORCH_REPO_ROOT = opts.repoDir;
  process.env.AGENT_ORCH_STATE_DIR ??= resolve(work, 'state');
  process.env.AGENT_ORCH_AUDIT_DIR ??= resolve(work, 'audit');
  process.env.AGENT_ORCH_WORKTREE_DIR ??= resolve(work, 'worktrees');
  process.env.AGENT_CLAUDE_MAX_BUDGET_USD = String(opts.maxCostUsd);
  process.env.GITHUB_TOKEN = opts.token;
  process.env.GITHUB_API_BASE = opts.apiBase;
  process.env.GITHUB_REPO_OWNER = opts.owner;
  process.env.GITHUB_REPO_NAME = opts.repo;
  resetConfigCache();

  let stdout = '';
  const io: CliIo = {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      for (const line of text.split('\n')) if (line !== '') log(`cli: ${line}`);
    },
  };
  try {
    log(`Kjører ${contract.id} mot ${opts.owner}/${opts.repo} (grense ${opts.maxCostUsd} USD).`);
    const doctorCode = await runCli(
      ['node', 'nokto-agent', 'doctor', '--base-branch', opts.baseBranch],
      io
    );
    stdout = '';
    if (doctorCode !== 0 && !opts.allowUnprotectedBase) {
      throw new E2eSmokeError('doctor fant problemer med basegrenen. Se loggen over.');
    }

    const code = await runCli(
      [
        'node',
        'nokto-agent',
        'run',
        '--task',
        contractFile,
        ...(opts.unsafeHost ? ['--unsafe-host'] : []),
        ...(opts.allowUnprotectedBase ? ['--allow-unprotected-base'] : []),
      ],
      io
    );
    let state: {
      phase?: string;
      prUrl?: string | null;
      failure?: { kind?: string; reason?: string } | null;
      usage?: { costUsd?: number };
      attempts?: Array<{ branchName?: string | null }>;
    } = {};
    try {
      state = JSON.parse(stdout) as typeof state;
    } catch {
      throw new E2eSmokeError(`run ga ikke JSON (exit ${code}).`);
    }
    const costUsd = state.usage?.costUsd ?? null;
    log(`run: exit ${code}, fase ${state.phase ?? 'ukjent'}, kostnad ${costUsd ?? 'ukjent'} USD.`);
    check(
      code === 0 && state.phase === 'pr_created' && typeof state.prUrl === 'string',
      `Oppgaven endte i fasen ${state.phase ?? 'ukjent'} (${state.failure?.kind ?? 'ingen feiltype'}: ` +
        `${state.failure?.reason ?? ''}).`
    );
    check(
      costUsd === null || costUsd <= opts.maxCostUsd,
      `Kostnaden ${costUsd} USD er over grensen ${opts.maxCostUsd} USD.`
    );

    const prNumber = Number(/\/pull\/(\d+)$/.exec(state.prUrl ?? '')?.[1]);
    check(Number.isInteger(prNumber) && prNumber > 0, `Ugyldig PR-adresse: ${state.prUrl}`);
    const branch = state.attempts?.at(-1)?.branchName ?? '';

    const pull = (await github(opts, 'GET', `/pulls/${prNumber}`)) as PullView;
    check(pull.state === 'open', `PR #${prNumber} er ${pull.state}, ikke åpen.`);
    check(!pull.merged, `PR #${prNumber} er flettet. Orkestratoren skal aldri flette.`);
    check(pull.base.ref === opts.baseBranch, `PR #${prNumber} har base ${pull.base.ref}.`);
    check(
      pull.head.ref === branch && branch.startsWith('agent/'),
      `PR #${prNumber} har head ${pull.head.ref}, forventet agentgrenen ${branch}.`
    );

    const files = (await github(
      opts,
      'GET',
      `/pulls/${prNumber}/files?per_page=100`
    )) as PullFile[];
    check(
      files.length === 1 && files[0]?.filename === target.path && files[0].status === 'added',
      `PR #${prNumber} endrer ${files.map((f) => `${f.filename} (${f.status})`).join(', ')}, ` +
        `forventet bare ${target.path} (added).`
    );
    check(
      files[0]?.patch?.includes(`+${target.content.trim()}`) === true &&
        files[0].additions === 1 &&
        files[0].deletions === 0,
      `${target.path} har ikke innholdet "${target.content.trim()}".`
    );
    log(`PR #${prNumber} er riktig: ${pull.html_url}`);

    let cleanedUp = false;
    if (!opts.keepPr) {
      await github(opts, 'PATCH', `/pulls/${prNumber}`, { state: 'closed' });
      await github(opts, 'DELETE', `/git/refs/heads/${branch}`);
      cleanedUp = true;
      log(`PR #${prNumber} lukket og ${branch} slettet.`);
    }
    return { taskId: contract.id, prNumber, prUrl: pull.html_url, branch, costUsd, cleanedUp };
  } finally {
    for (const name of Object.keys(process.env)) {
      if (!(name in restore)) delete process.env[name];
    }
    Object.assign(process.env, restore);
    resetConfigCache();
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await runE2eSmoke(optionsFromEnv());
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (err) {
    process.stderr.write(`E2E-røyktesten feilet: ${(err as Error).message}\n`);
    process.exitCode = 1;
  }
}
