/**
 * v2.1.0: hele flyten i den ekte sandboxen, fra `run-queue` til PR, uten --unsafe-host.
 * Opt-in: NOKTO_SANDBOX_DOCKER=1. Kjøres i CI-jobben "sandbox".
 *
 * Imaget er AGENT_SANDBOX_IMAGE med ett tillegg: modellkallene til claude og codex går til
 * tests/fixtures/fake-agent.mjs. Alt annet er ekte: containerne, seccomp-profilen, egress-proxyen,
 * mountene, git, og `codex sandbox`, som avgjør om Codex kan skrive. Testen beviser at
 * orkestratoren og sandboxen virker sammen. Den beviser ikke hva ekte modeller svarer.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../../src/cliProgram.js';
import { PKG_ROOT } from '../../src/config.js';
import { TESTED_CLI_VERSIONS } from '../../src/providers/cliVersions.js';
import type { TaskContract } from '../../src/types.js';
import { applyEnv, createE2eWorld, e2eContract, git, type E2eWorld } from '../helpers/e2e.js';

const enabled = process.env.NOKTO_SANDBOX_DOCKER === '1';
const baseImage = process.env.AGENT_SANDBOX_IMAGE ?? 'nokto-agent-sandbox:latest';
const dockerBin = process.env.AGENT_SANDBOX_DOCKER_BIN ?? 'docker';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- JSON fra CLI-en
type Json = any;

const plan = {
  structured: {
    summary: 'Legg til notes/hello.md med hilsenen.',
    steps: [{ order: 1, description: 'Skriv notes/hello.md', files: ['notes/hello.md'] }],
    risks: [],
    filesExpectedToChange: ['notes/hello.md'],
  },
};
const implement = {
  files: { 'notes/hello.md': 'Hei fra agenten.\n' },
  message: 'Skrev notes/hello.md.',
};
const approve = { structured: { approved: true, findings: [] } };

/**
 * Modellkall går til den falske agenten; `--version` og `codex sandbox` til den ekte CLI-en.
 * Som ekte Codex 0.179.0 krever den falske `CODEX_API_KEY`: `OPENAI_API_KEY` er ingen innlogging.
 */
function wrapper(cli: 'claude' | 'codex'): string {
  return [
    '#!/bin/sh',
    `case "$1" in --version|sandbox) exec /opt/fake/${cli}-real "$@" ;; esac`,
    ...(cli === 'codex'
      ? ['[ -n "$CODEX_API_KEY" ] || { echo "Error: Not logged in." >&2; exit 1; }']
      : []),
    'cp /opt/fake/scenario.json "$HOME/scenario.json"',
    `exec node /opt/fake/fake-agent.mjs ${cli} "$HOME/scenario.json" "$@"`,
    '',
  ].join('\n');
}

describe.skipIf(!enabled)('Hele flyten i ekte Docker-sandbox (NOKTO_SANDBOX_DOCKER=1)', () => {
  const image = `nokto-e2e-sandbox:${randomBytes(4).toString('hex')}`;
  let world: E2eWorld;
  let restoreEnv: () => void;

  beforeAll(async () => {
    const setup = await createE2eWorld();
    try {
      const ctx = resolve(setup.root, 'image');
      mkdirSync(ctx);
      copyFileSync(
        resolve(PKG_ROOT, 'tests/fixtures/fake-agent.mjs'),
        resolve(ctx, 'fake-agent.mjs')
      );
      writeFileSync(resolve(ctx, 'claude'), wrapper('claude'));
      writeFileSync(resolve(ctx, 'codex'), wrapper('codex'));
      writeFileSync(
        resolve(ctx, 'scenario.json'),
        JSON.stringify({
          responses: {
            'claude:plan': plan,
            'claude:implement': implement,
            'claude:review': approve,
            'codex:implement': implement,
            'codex:review': approve,
          },
        })
      );
      writeFileSync(
        resolve(ctx, 'Dockerfile'),
        [
          `FROM ${baseImage}`,
          'USER root',
          'COPY fake-agent.mjs scenario.json /opt/fake/',
          'COPY claude codex /opt/fake/bin/',
          'RUN for cli in claude codex; do ' +
            'real="$(readlink -f "$(command -v $cli)")"; ' +
            'printf \'#!/bin/sh\\nexec "%s" "$@"\\n\' "$real" > /opt/fake/$cli-real; done; ' +
            'chmod -R a+rX /opt/fake; chmod a+x /opt/fake/bin/* /opt/fake/*-real',
          'ENV PATH=/opt/fake/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
          'USER node',
          '',
        ].join('\n')
      );
      execFileSync(dockerBin, ['build', '-q', '-t', image, ctx], { stdio: 'pipe' });
    } finally {
      await setup.close();
    }
  }, 180_000);

  afterAll(() => {
    try {
      execFileSync(dockerBin, ['image', 'rm', '-f', image], { stdio: 'ignore' });
    } catch {
      // imaget ble aldri bygget
    }
  }, 60_000);

  beforeEach(async () => {
    world = await createE2eWorld();
    restoreEnv = applyEnv({
      ...world.env,
      AGENT_SANDBOX_DOCKER_BIN: dockerBin,
      AGENT_SANDBOX_IMAGE: image,
      // Bare tilstedeværelsen sjekkes. Ingen kall når en leverandør.
      ANTHROPIC_API_KEY: ['falsk', 'claude'].join('-'),
      OPENAI_API_KEY: ['falsk', 'codex'].join('-'),
    });
    delete process.env.CODEX_API_KEY;
    delete process.env.OPENAI_BASE_URL;
  });

  afterEach(async () => {
    restoreEnv();
    await world.close();
  });

  async function cli(...args: string[]): Promise<{ code: number; stderr: string; json: Json }> {
    let stdout = '';
    let stderr = '';
    const code = await runCli(['node', 'nokto-agent', ...args], {
      stdout: (t) => void (stdout += t),
      stderr: (t) => void (stderr += t),
    });
    return { code, stderr, json: stdout.startsWith('{') ? (JSON.parse(stdout) as Json) : null };
  }

  /** Kontrakten uten egne leverandørlister, så standardverdiene gjelder. */
  function defaults(id: string): string {
    return world.contractFile({
      ...e2eContract(id),
      constraints: { maxRetries: 0, timeoutMinutes: 5 },
    } as unknown as TaskContract);
  }

  function audit(id: string): Json[] {
    return readFileSync(resolve(world.auditDir, `${id}.jsonl`), 'utf8')
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => JSON.parse(l) as Json);
  }

  it('standardkontrakter går fra kø til PR i sandboxen, med uavhengig gjennomgang', async () => {
    const doctor = await cli('doctor');
    expect(doctor.json.sandbox.available, doctor.stderr).toBe(true);
    expect(doctor.json.sandbox.agents.claude).toContain(TESTED_CLI_VERSIONS.claude);
    expect(doctor.json.readiness).toMatchObject({ ready: true, problems: [] });
    // Under Dockers standard seccomp-profil kan ikke Codex skrive, og Claude tar over.
    const codexWrites = doctor.json.sandbox.codexWriteBlocker === null;
    const implementer = codexWrites ? 'codex' : 'claude';
    const independent = codexWrites ? 'claude' : 'codex';
    expect(doctor.json.readiness).toMatchObject({ implementer, independentReviewer: independent });

    const files = [defaults('sbx-a'), defaults('sbx-b')];
    const res = await cli('run-queue', '--max-cost-usd', '2', '--tasks', ...files);
    expect(res.code, res.stderr).toBe(0);
    expect(res.json.tasks.map((t: Json) => t.outcome)).toEqual(['pr_created', 'pr_created']);

    for (const id of ['sbx-a', 'sbx-b']) {
      const events = audit(id);
      expect(events.some((e) => e.type === 'sandbox_disabled')).toBe(false);
      const calls = events.filter((e) => e.type === 'provider_call');
      expect(calls.map((c) => `${c.provider}:${c.role}`)).toEqual(
        codexWrites
          ? ['claude:plan', 'codex:implement', 'claude:review']
          : ['claude:plan', 'claude:implement', 'claude:review', 'codex:secondary_review']
      );
      const skipped = events.filter((e) => e.type === 'implementer_unavailable');
      expect(skipped).toHaveLength(codexWrites ? 0 : 1);
    }
    const branches = git(world.remote, 'for-each-ref', '--format=%(refname)', 'refs/heads/agent/')
      .trim()
      .split('\n');
    expect(branches).toHaveLength(2);
    for (const b of branches) {
      expect(git(world.remote, 'show', `${b}:notes/hello.md`)).toBe('Hei fra agenten.\n');
    }
    expect((await cli('audit', 'verify')).code).toBe(0);
  }, 180_000);

  it('uten nøkkel for en uavhengig gjennomgang stopper oppgaven før første modellkall', async () => {
    delete process.env.OPENAI_API_KEY;
    const res = await cli('run-queue', '--tasks', defaults('sbx-key'));
    expect(res.code).toBe(1);
    const [task] = res.json.tasks;
    expect(task).toMatchObject({ outcome: 'failed', resumable: true, calls: 0, costUsd: 0 });
    expect(task.failure.kind).toBe('provider_unavailable');
    expect(task.failure.reason).toMatch(/uavhengig gjennomgang/);
    expect(audit('sbx-key').some((e) => e.type === 'provider_call')).toBe(false);

    // Med nøkkelen på plass fortsetter samme kommando oppgaven.
    process.env.OPENAI_API_KEY = ['falsk', 'codex'].join('-');
    const again = await cli('run-queue', '--tasks', defaults('sbx-key'));
    expect(again.code, again.stderr).toBe(0);
    expect(again.json.tasks[0]).toMatchObject({ outcome: 'pr_created', resumed: true });
  }, 180_000);
});
