import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TESTED_CLI_VERSIONS } from '../../src/providers/cliVersions.js';
import { resetConfigCache } from '../../src/config.js';
import type { TaskContract } from '../../src/types.js';

/**
 * Felles oppsett for CLI-, MCP- og ende-til-ende-testene (P1-5): et git-repo med lokal
 * bare-remote som origin, falske claude- og codex-binærer (tests/fixtures/fake-agent.mjs),
 * en falsk GitHub-API-server og miljøvariablene orkestratoren leser. Ingen nett, ingen
 * modell, ingen ekte nøkler.
 */

const FAKE_AGENT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'fixtures',
  'fake-agent.mjs'
);

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@test.local',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@test.local',
};

/** git uten signering og push-forhandling fra brukerens globale konfig. */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'commit.gpgsign=false', '-c', 'push.negotiate=false', ...args],
    {
      cwd,
      encoding: 'utf8',
      env: GIT_ENV,
    }
  );
}

export function writeFile(root: string, rel: string, content: string): void {
  const full = resolve(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

/** Svar fra den falske agenten for én nøkkel (`claude:plan`, `codex:implement` osv.). */
export interface FakeResponse {
  structured?: unknown;
  message?: string;
  files?: Record<string, string>;
  exitCode?: number;
  stderr?: string;
  isError?: boolean;
  costUsd?: number;
  sleepMs?: number;
}

export type FakeResponses = Record<string, FakeResponse | FakeResponse[]>;

export interface FakeCall {
  provider: 'claude' | 'codex';
  role: string;
  key: string;
  call: number;
  args: string[];
  cwd: string;
  stdinBytes: number;
}

/** Svarene for en vellykket kjøring: claude planlegger og gjennomgår, codex implementerer. */
export function happyResponses(): FakeResponses {
  return {
    'claude:plan': {
      structured: {
        summary: 'Legg til notes/hello.md med hilsenen.',
        steps: [{ order: 1, description: 'Skriv notes/hello.md', files: ['notes/hello.md'] }],
        risks: [],
        filesExpectedToChange: ['notes/hello.md'],
      },
    },
    'claude:validate': { structured: { approved: true, reasons: ['Planen holder seg i scope.'] } },
    'codex:implement': {
      files: { 'notes/hello.md': 'Hei fra agenten.\n' },
      message: 'Skrev notes/hello.md.',
    },
    'claude:review': { structured: { approved: true, findings: [] } },
    'codex:review': { structured: { approved: true, findings: [] } },
  };
}

/** Oppgavekontrakt for testrepoet. Verifiseringen sjekker filen agenten skal skrive. */
export function e2eContract(id: string, overrides: Partial<TaskContract> = {}): TaskContract {
  return {
    id,
    title: `E2E ${id}`,
    goal: 'Legg til notes/hello.md med teksten "Hei fra agenten."',
    scope: {
      description: 'Bare notes/.',
      allowedPaths: ['notes/**'],
      disallowedPaths: [],
      allowProtectedPaths: [],
      immutablePaths: [],
    },
    acceptanceCriteria: ['notes/hello.md finnes og inneholder hilsenen'],
    testRequirements: { commands: ['node scripts/check.mjs'], mustPass: true },
    constraints: {
      maxRetries: 0,
      timeoutMinutes: 5,
      allowedImplementers: ['codex'],
      reviewers: ['claude'],
      secondaryReviewers: ['codex'],
      requireIndependentReview: true,
    },
    git: { baseBranch: 'main', branchPrefix: 'agent/' },
    metadata: { labels: ['test'] },
    ...overrides,
  };
}

export interface FakeGitHubRequest {
  method: string;
  path: string;
  authorized: boolean;
  body: unknown;
}

export interface FakeGitHub {
  url: string;
  requests: FakeGitHubRequest[];
  /** true: basegrenen krever PR med godkjenning og blokkerer force-push. */
  protectedBase: boolean;
  /** Statuskoden POST /pulls svarer med når den ikke er 201. */
  pullsStatus: number;
  close(): Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  if (text === '') return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

interface FakePull {
  number: number;
  head: string;
  base: string;
  state: 'open' | 'closed';
}

/** PR-filene slik GitHub viser dem, regnet ut fra grenene i den lokale bare-remoten. */
function pullFiles(remote: string, pull: FakePull): unknown[] {
  const range = `refs/heads/${pull.base}...refs/heads/${pull.head}`;
  const statuses: Record<string, string> = { A: 'added', M: 'modified', D: 'removed' };
  return git(remote, 'diff', '--name-status', range)
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((line) => {
      const [code = '', filename = ''] = line.split('\t');
      const [additions = '0', deletions = '0'] = git(
        remote,
        'diff',
        '--numstat',
        range,
        '--',
        filename
      )
        .trim()
        .split('\t');
      const diff = git(remote, 'diff', range, '--', filename);
      return {
        filename,
        status: statuses[code.charAt(0)] ?? 'modified',
        additions: Number(additions),
        deletions: Number(deletions),
        patch: diff.slice(Math.max(0, diff.indexOf('@@'))),
      };
    });
}

/**
 * Falsk GitHub REST-API for repoet `owner/repo`: regelsett, PR, etiketter, og med `remote`
 * også visning, filer, lukking av PR og sletting av grener i den lokale bare-remoten.
 */
export async function startFakeGitHub(
  owner: string,
  repo: string,
  remote?: string
): Promise<FakeGitHub> {
  const state = { protectedBase: true, pullsStatus: 201 };
  const requests: FakeGitHubRequest[] = [];
  const pulls = new Map<number, FakePull>();
  let nextPr = 1;
  const server: Server = createServer((req, res) => {
    void (async () => {
      const body = await readBody(req);
      const path = req.url ?? '';
      requests.push({
        method: req.method ?? '',
        path,
        authorized: req.headers.authorization === `Bearer ${FAKE_GITHUB_TOKEN}`,
        body,
      });
      const send = (status: number, value: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      const base = `/repos/${owner}/${repo}`;
      if (req.method === 'GET' && path.startsWith(`${base}/rules/branches/`)) {
        return send(
          200,
          state.protectedBase
            ? [
                { type: 'pull_request', parameters: { required_approving_review_count: 1 } },
                { type: 'non_fast_forward' },
              ]
            : []
        );
      }
      if (req.method === 'GET' && /\/branches\/[^/]+\/protection$/.test(path)) {
        return send(404, { message: 'Branch not protected' });
      }
      if (req.method === 'POST' && path === `${base}/labels`) return send(201, {});
      if (req.method === 'POST' && path === `${base}/pulls`) {
        if (state.pullsStatus !== 201) return send(state.pullsStatus, { message: 'falsk feil' });
        const number = nextPr++;
        const input = body as { head: string; base: string };
        pulls.set(number, { number, head: input.head, base: input.base, state: 'open' });
        return send(201, {
          number,
          url: `${fake.url}${base}/pulls/${number}`,
          html_url: `https://github.test/${owner}/${repo}/pull/${number}`,
        });
      }
      if (req.method === 'POST' && /\/issues\/\d+\/labels$/.test(path)) return send(200, []);
      const pullMatch = new RegExp(`^${base}/pulls/(\\d+)(/files)?(\\?.*)?$`).exec(path);
      const pull = pullMatch ? pulls.get(Number(pullMatch[1])) : undefined;
      if (pull && req.method === 'GET' && pullMatch?.[2] === '/files' && remote) {
        return send(200, pullFiles(remote, pull));
      }
      if (pull && req.method === 'GET' && pullMatch?.[2] === undefined) {
        return send(200, {
          number: pull.number,
          state: pull.state,
          merged: false,
          draft: false,
          html_url: `https://github.test/${owner}/${repo}/pull/${pull.number}`,
          head: { ref: pull.head },
          base: { ref: pull.base },
        });
      }
      if (pull && req.method === 'PATCH' && pullMatch?.[2] === undefined) {
        if ((body as { state?: string }).state === 'closed') pull.state = 'closed';
        return send(200, { number: pull.number, state: pull.state });
      }
      const refMatch = new RegExp(`^${base}/git/refs/heads/(.+)$`).exec(path);
      if (refMatch?.[1] && req.method === 'DELETE' && remote) {
        git(remote, 'update-ref', '-d', `refs/heads/${refMatch[1]}`);
        res.writeHead(204);
        res.end();
        return;
      }
      return send(404, { message: 'Not Found' });
    })();
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const port = (server.address() as AddressInfo).port;
  const fake: FakeGitHub = {
    url: `http://127.0.0.1:${port}`,
    requests,
    get protectedBase() {
      return state.protectedBase;
    },
    set protectedBase(v: boolean) {
      state.protectedBase = v;
    },
    get pullsStatus() {
      return state.pullsStatus;
    },
    set pullsStatus(v: number) {
      state.pullsStatus = v;
    },
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
  return fake;
}

/** Testtoken for den falske GitHub-serveren. Ikke et ekte tokenformat. */
export const FAKE_GITHUB_TOKEN = ['fake', 'github', 'token', 'for', 'tests'].join('-');

export interface E2eWorld {
  root: string;
  repo: string;
  remote: string;
  stateDir: string;
  auditDir: string;
  worktreeDir: string;
  claudeBin: string;
  codexBin: string;
  github: FakeGitHub;
  /** Skriver kontrakten til en fil og gir stien. */
  contractFile(contract: TaskContract): string;
  /** Erstatter svarene til den falske agenten og nullstiller tellerne og kall-loggen. */
  setResponses(responses: FakeResponses): void;
  calls(): FakeCall[];
  /** Miljøet orkestratoren skal kjøre med (CLI i samme prosess, eller som barneprosess). */
  env: Record<string, string>;
  close(): Promise<void>;
}

/**
 * Bygger testverdenen: repo med `scripts/check.mjs` og README på main, pushet til en lokal
 * bare-remote; falske agenter; falsk GitHub. Sandboxen pekes mot en Docker-binær som ikke
 * finnes, så den er utilgjengelig uansett vert, og kjøringene bruker --unsafe-host.
 */
export async function createE2eWorld(): Promise<E2eWorld> {
  const root = mkdtempSync(resolve(tmpdir(), 'nokto-e2e-'));
  const repo = resolve(root, 'repo');
  const remote = resolve(root, 'origin.git');
  mkdirSync(repo);
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  git(repo, 'init', '-q', '-b', 'main');
  writeFile(repo, 'README.md', '# Testrepo\n');
  writeFile(
    repo,
    'scripts/check.mjs',
    [
      "import { readFileSync } from 'node:fs';",
      "const text = readFileSync('notes/hello.md', 'utf8');",
      "if (!text.includes('Hei fra agenten.')) {",
      "  console.error('notes/hello.md mangler hilsenen');",
      '  process.exit(1);',
      '}',
      "console.log('ok');",
      '',
    ].join('\n')
  );
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', '-q', 'origin', 'main');

  const bins = resolve(root, 'bin');
  mkdirSync(bins);
  const scenario = resolve(root, 'scenario.json');
  const log = resolve(root, 'calls.jsonl');
  const setResponses = (responses: FakeResponses): void => {
    rmSync(`${scenario}.counts.json`, { force: true });
    rmSync(log, { force: true });
    writeFileSync(
      scenario,
      JSON.stringify({
        log,
        versions: {
          claude: `${TESTED_CLI_VERSIONS.claude} (Claude Code)`,
          codex: `codex-cli ${TESTED_CLI_VERSIONS.codex}`,
        },
        responses,
      })
    );
  };
  setResponses(happyResponses());
  const wrapper = (provider: string): string => {
    const path = resolve(bins, provider);
    writeFileSync(
      path,
      `#!/bin/sh\nexec "${process.execPath}" "${FAKE_AGENT}" ${provider} "${scenario}" "$@"\n`
    );
    chmodSync(path, 0o755);
    return path;
  };
  const claudeBin = wrapper('claude');
  const codexBin = wrapper('codex');

  const github = await startFakeGitHub('test-owner', 'test-repo', remote);
  const stateDir = resolve(root, 'state');
  const auditDir = resolve(root, 'audit');
  const worktreeDir = resolve(root, 'worktrees');

  const env: Record<string, string> = {
    AGENT_ORCH_REPO_ROOT: repo,
    AGENT_ORCH_STATE_DIR: stateDir,
    AGENT_ORCH_AUDIT_DIR: auditDir,
    AGENT_ORCH_WORKTREE_DIR: worktreeDir,
    AGENT_CLAUDE_BIN: claudeBin,
    AGENT_CODEX_BIN: codexBin,
    AGENT_GITLEAKS: 'off',
    AGENT_STEP_RETRIES: '0',
    AGENT_SANDBOX_DOCKER_BIN: resolve(root, 'no-docker'),
    GITHUB_TOKEN: FAKE_GITHUB_TOKEN,
    GITHUB_API_BASE: github.url,
    GITHUB_REPO_OWNER: 'test-owner',
    GITHUB_REPO_NAME: 'test-repo',
  };

  return {
    root,
    repo,
    remote,
    stateDir,
    auditDir,
    worktreeDir,
    claudeBin,
    codexBin,
    github,
    env,
    contractFile(contract) {
      const path = resolve(root, `${contract.id}.json`);
      writeFileSync(path, JSON.stringify(contract, null, 2));
      return path;
    },
    setResponses,
    calls() {
      let text = '';
      try {
        text = readFileSync(log, 'utf8');
      } catch {
        return [];
      }
      return text
        .split('\n')
        .filter((l) => l.trim() !== '')
        .map((l) => JSON.parse(l) as FakeCall);
    },
    async close() {
      await github.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** Miljøvariabler som kan endre en kjøring og derfor fjernes under testene. */
const ISOLATED_ENV_PREFIXES = ['AGENT_', 'GITHUB_', 'GEMINI_', 'OTEL_'];

/**
 * Setter `env` i process.env (og fjerner andre AGENT_-, GITHUB_-, GEMINI_- og OTEL_-variabler)
 * for en test i samme prosess. Gir en funksjon som setter alt tilbake.
 */
export function applyEnv(env: Record<string, string>): () => void {
  const saved = { ...process.env };
  for (const name of Object.keys(process.env)) {
    if (ISOLATED_ENV_PREFIXES.some((p) => name.startsWith(p))) delete process.env[name];
  }
  Object.assign(process.env, env);
  resetConfigCache();
  return () => {
    for (const name of Object.keys(process.env)) {
      if (!(name in saved)) delete process.env[name];
    }
    Object.assign(process.env, saved);
    resetConfigCache();
  };
}
