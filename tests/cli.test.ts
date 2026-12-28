import { execFile, spawn } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cliProgram.js';
import { PKG_ROOT } from '../src/config.js';
import {
  applyEnv,
  createE2eWorld,
  e2eContract,
  git,
  happyResponses,
  writeFile,
  type E2eWorld,
} from './helpers/e2e.js';

/**
 * P1-5: CLI-en i samme prosess (runCli) mot falske claude- og codex-binærer, et ekte
 * git-repo med lokal bare-remote og en falsk GitHub-server. Ingen modellrolle er mocket:
 * argv, prompt på stdin, tolking av svarene, vaktene, push og PR kjører som i drift.
 */

const packageJson = JSON.parse(readFileSync(resolve(PKG_ROOT, 'package.json'), 'utf8')) as {
  version: string;
};

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
  json: unknown;
}

async function cli(...args: string[]): Promise<CliResult> {
  let stdout = '';
  let stderr = '';
  const code = await runCli(['node', 'nokto-agent', ...args], {
    stdout: (t) => {
      stdout += t;
    },
    stderr: (t) => {
      stderr += t;
    },
  });
  let json: unknown = null;
  try {
    json = JSON.parse(stdout) as unknown;
  } catch {
    json = null;
  }
  return { code, stdout, stderr, json };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- JSON fra CLI-en
type Json = any;

function auditEvents(world: E2eWorld, taskId: string): string[] {
  return readFileSync(resolve(world.auditDir, `${taskId}.jsonl`), 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => (JSON.parse(l) as { type: string }).type);
}

function remoteBranches(world: E2eWorld): string[] {
  return git(world.remote, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/')
    .split('\n')
    .filter((b) => b !== '');
}

let world: E2eWorld;
let restoreEnv: () => void;

beforeEach(async () => {
  world = await createE2eWorld();
  restoreEnv = applyEnv(world.env);
});

afterEach(async () => {
  restoreEnv();
  await world.close();
});

describe('CLI: argumenter og feilmeldinger', () => {
  it('--version og --help gir exit 0', async () => {
    const version = await cli('--version');
    expect(version.code).toBe(0);
    expect(version.stdout.trim()).toBe(packageJson.version);

    const help = await cli('--help');
    expect(help.code).toBe(0);
    for (const cmd of [
      'doctor',
      'plan',
      'run',
      'run-queue',
      'dry-run',
      'resume',
      'cancel',
      'publish',
      'audit',
    ]) {
      expect(help.stdout).toContain(cmd);
    }
  });

  it('ukjent kommando og manglende påkrevd valg gir exit 1 fra commander', async () => {
    const unknown = await cli('deploy');
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain("unknown command 'deploy'");

    const missing = await cli('run');
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('--task <fil>');
  });

  it('manglende AGENT_ORCH_REPO_ROOT gir melding uten stack trace', async () => {
    delete process.env.AGENT_ORCH_REPO_ROOT;
    const res = await cli('status');
    expect(res.code).toBe(1);
    expect(res.stderr).toMatch(/^Feil: AGENT_ORCH_REPO_ROOT er ikke satt/);
    expect(res.stderr).not.toMatch(/\n\s+at /);
  });

  it('en kontraktfil som ikke finnes, gir melding uten stack trace', async () => {
    const res = await cli(
      'plan',
      '--task',
      resolve(world.root, 'finnes-ikke.yaml'),
      '--unsafe-host'
    );
    expect(res.code).toBe(1);
    expect(res.stderr).toMatch(/^Feil: Kunne ikke lese oppgavefil/);
    expect(res.stderr).not.toMatch(/\n\s+at /);
  });

  it('ukjent oppgave-id gir exit 1 for status, resume, cancel og publish', async () => {
    for (const cmd of ['status', 'resume', 'cancel', 'publish']) {
      const res = await cli(cmd, '--task-id', 'finnes-ikke');
      expect(res.code, cmd).toBe(1);
      expect(res.stderr, cmd).toBe('Feil: Ingen lagret oppgave med id "finnes-ikke".\n');
    }
  });

  it('ugyldig oppgave-id avvises før filsystemet brukes', async () => {
    const res = await cli('audit', 'verify', '--task-id', '../utenfor');
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('Ugyldig oppgave-id');
  });
});

describe('CLI: doctor', () => {
  it('finner de falske CLI-ene med kontrakttestet versjon og melder sandboxen utilgjengelig', async () => {
    const res = await cli('doctor');
    expect(res.code).toBe(0);
    const json = res.json as Json;
    const byName = Object.fromEntries(json.providers.map((p: Json) => [p.provider, p]));
    expect(byName.claude.available).toBe(true);
    expect(byName.claude.versionTested).toBe(true);
    expect(byName.codex.available).toBe(true);
    expect(byName.codex.versionTested).toBe(true);
    expect(byName.gemini.available).toBe(false);
    expect(json.sandbox.available).toBe(false);
    expect(json.readiness.ready).toBe(false);
    expect(json.gitleaks.mode).toBe('off');
    expect(json.telemetry).toBeDefined();
    expect(json.baseBranchProtection).toBeUndefined();
    expect(res.stderr).toContain('Advarsel: sandboxen er utilgjengelig');
    expect(res.stderr).not.toContain('verken claude eller codex');
  });

  it('advarer når verken claude eller codex finnes', async () => {
    process.env.AGENT_CLAUDE_BIN = resolve(world.root, 'mangler-claude');
    process.env.AGENT_CODEX_BIN = resolve(world.root, 'mangler-codex');
    const res = await cli('doctor');
    expect(res.code).toBe(0);
    expect(res.stderr).toContain('verken claude eller codex er tilgjengelig');
  });

  it('--base-branch gir exit 1 når basegrenen ikke er beskyttet', async () => {
    const ok = await cli('doctor', '--base-branch', 'main');
    expect(ok.code).toBe(0);
    expect((ok.json as Json).baseBranchProtection.ok).toBe(true);

    world.github.protectedBase = false;
    const bad = await cli('doctor', '--base-branch', 'main');
    expect(bad.code).toBe(1);
    expect((bad.json as Json).baseBranchProtection.ok).toBe(false);
    expect(bad.stderr).toContain('Advarsel: basegrenen "main" oppfyller ikke kravene');
  });

  it('AGENT_GITLEAKS=required uten binær gir advarsel', async () => {
    process.env.AGENT_GITLEAKS = 'required';
    process.env.AGENT_GITLEAKS_BIN = resolve(world.root, 'mangler-gitleaks');
    const res = await cli('doctor');
    expect(res.code).toBe(0);
    expect(res.stderr).toMatch(/Advarsel: .*gitleaks/);
  });
});

describe('CLI: run ende til ende', () => {
  it('plan, implementering, review, verifisering, push og PR', async () => {
    const contract = e2eContract('cli-happy');
    const res = await cli('run', '--task', world.contractFile(contract), '--unsafe-host');
    expect(res.stderr).toBe('');
    expect(res.code).toBe(0);
    const state = res.json as Json;
    expect(state.phase).toBe('pr_created');
    expect(state.prUrl).toBe('https://github.test/test-owner/test-repo/pull/1');
    expect(state.usage.calls).toBeGreaterThan(0);

    // Rollene i riktig rekkefølge, med prompten på stdin og aldri i argv.
    const calls = world.calls();
    expect(calls.map((c) => c.key)).toEqual(['claude:plan', 'codex:implement', 'claude:review']);
    for (const c of calls) {
      expect(c.stdinBytes, c.key).toBeGreaterThan(200);
      expect(c.args.join(' '), c.key).not.toContain(contract.goal);
    }
    const [plan, implement, review] = calls;
    expect(plan?.args.slice(0, 5)).toEqual([
      '-p',
      '--output-format',
      'json',
      '--permission-mode',
      'plan',
    ]);
    expect(review?.args).toContain('plan');
    expect(implement?.args.slice(0, 3)).toEqual(['-a', 'never', 'exec']);
    expect(implement?.args).toContain('workspace-write');
    expect(implement?.args.at(-1)).toBe('-');
    expect(implement?.cwd.startsWith(world.worktreeDir)).toBe(true);

    // Den sjekkede commiten ligger på agentgrenen i remoten; main er urørt.
    const branch = remoteBranches(world).find((b) => b.startsWith('agent/'));
    expect(branch).toBeDefined();
    expect(git(world.remote, 'show', `${branch}:notes/hello.md`)).toBe('Hei fra agenten.\n');
    expect(git(world.remote, 'rev-parse', 'main')).toBe(git(world.repo, 'rev-parse', 'main'));

    // PR mot main med token, aldri auto-merge.
    const pulls = world.github.requests.filter(
      (r) => r.method === 'POST' && r.path.endsWith('/pulls')
    );
    expect(pulls).toHaveLength(1);
    const pr = pulls[0] as Json;
    expect(pr.authorized).toBe(true);
    expect(pr.body.head).toBe(branch);
    expect(pr.body.base).toBe('main');
    expect(pr.body.title).toBe('[agent] E2E cli-happy');
    expect(pr.body.draft).toBe(false);
    expect(JSON.stringify(pr.body)).not.toMatch(/auto_?merge/i);
    expect(world.github.requests.some((r) => /auto.?merge/i.test(r.path))).toBe(false);

    // Auditloggen: verten uten sandbox er registrert, og kjeden holder.
    const events = auditEvents(world, contract.id);
    for (const e of [
      'sandbox_disabled',
      'base_protection_verified',
      'review_finished',
      'pr_created',
    ]) {
      expect(events, e).toContain(e);
    }
    const verify = await cli('audit', 'verify', '--task-id', contract.id);
    expect(verify.code).toBe(0);
    expect((verify.json as Json)[0].ok).toBe(true);

    // status for alle og for én.
    const list = await cli('status');
    expect(list.code).toBe(0);
    expect(list.json).toEqual([
      expect.objectContaining({ id: contract.id, phase: 'pr_created', resumable: null }),
    ]);
    const one = await cli('status', '--task-id', contract.id);
    expect((one.json as Json).prUrl).toBe(state.prUrl);

    // En ny run med samme id avvises.
    const again = await cli('run', '--task', world.contractFile(contract), '--unsafe-host');
    expect(again.code).toBe(1);
    expect(again.stderr).toContain(contract.id);
  });

  it('uten --unsafe-host og uten Docker stopper kjøringen med melding', async () => {
    const res = await cli('run', '--task', world.contractFile(e2eContract('cli-nosandbox')));
    expect(res.code).toBe(1);
    expect(res.stderr).toMatch(/Sandboxen kunne ikke startes|sandbox/i);
    expect(world.calls().filter((c) => c.role === 'implement')).toHaveLength(0);
    expect(remoteBranches(world)).toEqual(['main']);
  });

  it('ubeskyttet basegren stopper run; --allow-unprotected-base overstyrer og auditeres', async () => {
    world.github.protectedBase = false;
    const blocked = await cli(
      'run',
      '--task',
      world.contractFile(e2eContract('cli-base')),
      '--unsafe-host'
    );
    expect(blocked.code).toBe(1);
    expect(blocked.stderr).toMatch(/^Feil: /);
    expect(world.calls()).toHaveLength(0);

    const contract = e2eContract('cli-base-override');
    const res = await cli(
      'run',
      '--task',
      world.contractFile(contract),
      '--unsafe-host',
      '--allow-unprotected-base'
    );
    expect(res.code).toBe(0);
    expect((res.json as Json).phase).toBe('pr_created');
    expect(auditEvents(world, contract.id)).toContain('base_protection_overridden');
  });

  it('scope-brudd: ingenting pushes, ingen PR, og grenen ligger i karantene', async () => {
    world.setResponses({
      ...happyResponses(),
      'codex:implement': {
        files: { 'notes/hello.md': 'Hei fra agenten.\n', 'src/evil.ts': 'export const x = 1;\n' },
      },
    });
    const contract = e2eContract('cli-scope');
    const res = await cli('run', '--task', world.contractFile(contract), '--unsafe-host');
    expect(res.code).toBe(1);
    const state = res.json as Json;
    expect(state.phase).toBe('failed');
    expect(state.failure.kind).toBe('policy_violation');
    expect(remoteBranches(world)).toEqual(['main']);
    expect(world.github.requests.some((r) => r.path.endsWith('/pulls'))).toBe(false);
    const events = auditEvents(world, contract.id);
    expect(events).toContain('scope_violation');
    expect(events).toContain('quarantine_bundle');
    const quarantine = resolve(world.auditDir, 'quarantine');
    expect(readdirSync(quarantine).some((f) => f.endsWith('.bundle'))).toBe(true);
  });

  it('avvisning i review gir failed med funnet i begrunnelsen', async () => {
    world.setResponses({
      ...happyResponses(),
      'claude:review': {
        structured: {
          approved: false,
          findings: [
            { severity: 'blocker', file: 'notes/hello.md', summary: 'Feil hilsen i filen' },
          ],
        },
      },
    });
    const res = await cli(
      'run',
      '--task',
      world.contractFile(e2eContract('cli-reject')),
      '--unsafe-host'
    );
    expect(res.code).toBe(1);
    const state = res.json as Json;
    expect(state.phase).toBe('failed');
    expect(JSON.stringify(state)).toContain('Feil hilsen i filen');
    expect(remoteBranches(world)).toEqual(['main']);
  });

  it('feilet verifisering gir failed, og ingenting pushes', async () => {
    world.setResponses({
      ...happyResponses(),
      'codex:implement': { files: { 'notes/hello.md': 'Feil tekst.\n' } },
    });
    const res = await cli(
      'run',
      '--task',
      world.contractFile(e2eContract('cli-verify')),
      '--unsafe-host'
    );
    expect(res.code).toBe(1);
    const state = res.json as Json;
    expect(state.phase).toBe('failed');
    expect(state.attempts.at(-1).verify.passed).toBe(false);
    expect(remoteBranches(world)).toEqual(['main']);
  });

  it('dry-run planlegger uten å implementere eller opprette PR', async () => {
    const res = await cli(
      'dry-run',
      '--task',
      world.contractFile(e2eContract('cli-dry')),
      '--unsafe-host'
    );
    expect(res.code).toBe(0);
    expect((res.json as Json).dryRun).toBe(true);
    expect(world.calls().map((c) => c.key)).toEqual(['claude:plan']);
    expect(world.github.requests.some((r) => r.path.endsWith('/pulls'))).toBe(false);
  });
});

describe('CLI: run-queue', () => {
  const outcomes = (json: unknown): string[] =>
    (json as Json).tasks.map((t: Json) => `${t.id}:${t.outcome}`);
  const queueFiles = (...ids: string[]): string[] =>
    ids.map((id) => world.contractFile(e2eContract(id)));
  /** Claude oppgir 0.4 USD per kall: en oppgave koster 0.8 (plan og gjennomgang). */
  const priced = (): ReturnType<typeof happyResponses> => {
    const base = happyResponses();
    for (const key of ['claude:plan', 'claude:review']) {
      base[key] = { ...(base[key] as object), costUsd: 0.4 };
    }
    return base;
  };

  it('flere oppgaver gir hver sin gren og PR, i rekkefølge, og ingenting flettes', async () => {
    const main = git(world.remote, 'rev-parse', 'main');
    const tasks = queueFiles('ko-a', 'ko-b', 'ko-c');
    const res = await cli('run-queue', '--unsafe-host', '--max-cost-usd', '5', '--tasks', ...tasks);
    expect(res.code).toBe(0);
    const report = res.json as Json;
    expect(outcomes(report)).toEqual(['ko-a:pr_created', 'ko-b:pr_created', 'ko-c:pr_created']);
    expect(report).toMatchObject({ ok: true, stopReason: null, calls: 9, unpricedCalls: 3 });
    expect(report.costUsd).toBeCloseTo(0.06);
    expect(report.tasks.map((t: Json) => t.prUrl)).toEqual(
      [1, 2, 3].map((n) => `https://github.test/test-owner/test-repo/pull/${n}`)
    );
    expect(res.stderr).toContain('[1/3] ko-a: starter');
    expect(res.stderr).toContain('[3/3] ko-c: PR opprettet');
    expect(res.stderr).toContain('AGENT_CODEX_PRICE_USD_PER_MTOK');

    expect(remoteBranches(world).filter((b) => b.startsWith('agent/'))).toHaveLength(3);
    expect(git(world.remote, 'rev-parse', 'main')).toBe(main);
    expect(world.github.requests.some((r) => /merge/i.test(r.path))).toBe(false);

    const verify = await cli('audit', 'verify');
    expect(verify.code).toBe(0);
    const verified = verify.json as Json[];
    expect(verified).toHaveLength(4);
    expect(verified.every((f) => f.ok)).toBe(true);
  });

  it('en oppgave som avvises, stopper ikke de andre; --stop-on-failure gjør det', async () => {
    const reject = {
      structured: {
        approved: false,
        findings: [{ severity: 'blocker', file: 'notes/hello.md', summary: 'Feil hilsen' }],
      },
    };
    const ok = { structured: { approved: true, findings: [] } };
    world.setResponses({ ...happyResponses(), 'claude:review': [reject, ok] });
    const on = await cli('run-queue', '--unsafe-host', '--tasks', ...queueFiles('ga-a', 'ga-b'));
    expect(on.code).toBe(1);
    expect(outcomes(on.json)).toEqual(['ga-a:failed', 'ga-b:pr_created']);
    expect((on.json as Json).tasks[0]).toMatchObject({
      resumable: false,
      failure: { kind: 'review_rejected' },
    });
    expect((on.json as Json).stopReason).toBeNull();
    expect(on.stderr).toContain('ga-a: feilet (review_rejected)');

    world.setResponses({ ...happyResponses(), 'claude:review': [reject, ok] });
    const files = queueFiles('st-a', 'st-b');
    const stop = await cli('run-queue', '--unsafe-host', '--stop-on-failure', '--tasks', ...files);
    expect(stop.code).toBe(1);
    expect(outcomes(stop.json)).toEqual(['st-a:failed', 'st-b:not_started']);
    expect((stop.json as Json).stopReason).toBe('failure');
  });

  it('kostnadstaket er felles, stopper midt i en oppgave, og samme kommando fortsetter køen', async () => {
    world.setResponses(priced());
    const files = queueFiles('ta-a', 'ta-b', 'ta-c');
    const capped = await cli(
      'run-queue',
      '--unsafe-host',
      '--max-cost-usd',
      '1',
      '--tasks',
      ...files
    );
    expect(capped.code).toBe(1);
    const first = capped.json as Json;
    expect(outcomes(first)).toEqual(['ta-a:pr_created', 'ta-b:failed', 'ta-c:not_started']);
    expect(first.stopReason).toBe('budget');
    expect(first.costUsd).toBeCloseTo(1.2);
    expect(first.tasks[1]).toMatchObject({
      resumable: true,
      failure: { kind: 'run_budget_exceeded' },
    });
    // Claude får aldri lov til å bruke mer enn det som er igjen av taket.
    const budgets = world
      .calls()
      .filter((c) => c.provider === 'claude')
      .map((c) => Number(c.args[c.args.indexOf('--max-budget-usd') + 1]));
    expect(budgets.map((b) => Number(b.toFixed(2)))).toEqual([1, 0.6, 0.2]);
    expect(world.calls().map((c) => c.key)).toEqual([
      'claude:plan',
      'codex:implement',
      'claude:review',
      'claude:plan',
    ]);

    world.setResponses(priced());
    const rest = await cli(
      'run-queue',
      '--unsafe-host',
      '--max-cost-usd',
      '5',
      '--tasks',
      ...files
    );
    expect(rest.code).toBe(0);
    const second = rest.json as Json;
    expect(outcomes(second)).toEqual(['ta-a:already_done', 'ta-b:pr_created', 'ta-c:pr_created']);
    expect(second.tasks.map((t: Json) => t.resumed)).toEqual([false, true, false]);
    // Planen for ta-b er betalt og brukes igjen: 0.4 for den, 0.8 for ta-c.
    expect(second.costUsd).toBeCloseTo(1.2);
    expect(world.calls().filter((c) => c.key === 'claude:plan')).toHaveLength(1);
    expect(git(world.remote, 'for-each-ref', '--format=x', 'refs/heads/agent/').trim()).toBe(
      'x\nx\nx'
    );
  });

  it('oppgavens eget budsjett gjelder ved siden av taket og er endelig', async () => {
    world.setResponses(priced());
    const base = e2eContract('eg-a');
    const own = { ...base, constraints: { ...base.constraints, maxCostUsd: 0.3 } };
    const files = [world.contractFile(own), ...queueFiles('eg-b')];
    const res = await cli('run-queue', '--unsafe-host', '--max-cost-usd', '9', '--tasks', ...files);
    expect(outcomes(res.json)).toEqual(['eg-a:failed', 'eg-b:pr_created']);
    expect((res.json as Json).tasks[0]).toMatchObject({
      resumable: false,
      failure: { kind: 'budget_exceeded' },
    });
  });

  it('ingenting kjøres når én kontrakt er ugyldig, lik id eller endret siden start', async () => {
    const [good] = queueFiles('va-a');
    const bad = resolve(world.root, 'va-bad.json');
    writeFileSync(bad, '{"id":"va-bad"}');
    const res = await cli('run-queue', '--unsafe-host', '--tasks', good as string, bad);
    expect(res.code).toBe(1);
    expect(res.stderr).toMatch(/^Feil: Køen startet ikke:/);
    expect(res.stderr).toContain('va-bad.json');
    expect(res.stderr).not.toMatch(/\n\s+at /);
    expect(world.calls()).toEqual([]);

    // Avbrutt oppgave med endret kontrakt: resume ville stille brukt den gamle.
    world.setResponses({ ...happyResponses(), 'claude:review': { isError: true } });
    const stopped = await cli('run-queue', '--unsafe-host', '--tasks', good as string);
    expect((stopped.json as Json).tasks[0].resumable).toBe(true);
    const changed = world.contractFile({ ...e2eContract('va-a'), goal: 'Noe annet' });
    const again = await cli('run-queue', '--unsafe-host', '--tasks', changed);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain('er endret siden oppgave "va-a" ble startet');
  });

  it('en ferdig oppgave med endret kontrakt gir advarsel, ikke en ny kjøring', async () => {
    const files = queueFiles('fe-a');
    expect((await cli('run-queue', '--unsafe-host', '--tasks', ...files)).code).toBe(0);
    world.contractFile({ ...e2eContract('fe-a'), goal: 'Noe annet' });
    const again = await cli('run-queue', '--unsafe-host', '--tasks', ...files);
    expect(again.code).toBe(0);
    expect(outcomes(again.json)).toEqual(['fe-a:already_done']);
    expect(again.stderr).toContain('er ulik den oppgave "fe-a" ble kjørt med');
    expect((again.json as Json).warnings.join(' ')).toContain('Gi den en ny id');
  });

  it('PR-feil fra GitHub: arbeidet beholdes, og køen viser til publish', async () => {
    world.github.pullsStatus = 500;
    const files = queueFiles('pu-a');
    const res = await cli('run-queue', '--unsafe-host', '--tasks', ...files);
    expect(res.code).toBe(1);
    expect(outcomes(res.json)).toEqual(['pu-a:needs_publish']);
    expect(res.stderr).toContain('publish --task-id pu-a');

    world.github.pullsStatus = 201;
    expect((await cli('publish', '--task-id', 'pu-a')).code).toBe(0);
    const done = await cli('run-queue', '--unsafe-host', '--tasks', ...files);
    expect(done.code).toBe(0);
    expect(outcomes(done.json)).toEqual(['pu-a:already_done']);
  });

  it('vaktene er de samme: ubeskyttet basegren og manglende sandbox stopper køen uten modellkall', async () => {
    const noSandbox = await cli('run-queue', '--tasks', ...queueFiles('sa-a', 'sa-b'));
    expect(noSandbox.code).toBe(1);
    expect(outcomes(noSandbox.json)).toEqual(['sa-a:error', 'sa-b:not_started']);
    expect((noSandbox.json as Json).stopReason).toBe('sandbox');

    world.github.protectedBase = false;
    const base = await cli('run-queue', '--unsafe-host', '--tasks', ...queueFiles('ba-a', 'ba-b'));
    expect(base.code).toBe(1);
    expect(outcomes(base.json)).toEqual(['ba-a:error', 'ba-b:error']);
    expect(world.calls()).toEqual([]);
    expect(remoteBranches(world)).toEqual(['main']);
  });

  it('et ugyldig kostnadstak avvises av commander', async () => {
    const files = queueFiles('ug-a');
    for (const value of ['0', '-1', 'abc', '5usd', '']) {
      const res = await cli(
        'run-queue',
        '--unsafe-host',
        `--max-cost-usd=${value}`,
        '--tasks',
        ...files
      );
      expect(res.code, value).toBe(1);
      expect(res.stderr, value).toContain('Må være et tall over 0');
    }
    expect(world.calls()).toEqual([]);
  });
});

describe('CLI: resume, cancel og publish', () => {
  it('leverandørfeil i review kan gjenopptas fra lagret steg', async () => {
    world.setResponses({
      ...happyResponses(),
      'claude:review': { isError: true, stderr: 'falsk leverandørfeil' },
    });
    const contract = e2eContract('cli-resume');
    const first = await cli('run', '--task', world.contractFile(contract), '--unsafe-host');
    expect(first.code).toBe(1);
    expect((first.json as Json).failure.kind).toBe('provider_error');
    const listed = await cli('status');
    expect((listed.json as Json)[0].resumable).toBe(true);

    world.setResponses(happyResponses());
    const resumed = await cli('resume', '--task-id', contract.id, '--unsafe-host');
    expect(resumed.code).toBe(0);
    expect((resumed.json as Json).phase).toBe('pr_created');
    // Planen og implementeringen ble ikke kjørt på nytt.
    expect(world.calls().map((c) => c.key)).toEqual(['claude:review']);
  });

  it('cancel gjør en gjenopptakbar oppgave endelig', async () => {
    world.setResponses({ ...happyResponses(), 'claude:review': { isError: true } });
    const contract = e2eContract('cli-cancel');
    await cli('run', '--task', world.contractFile(contract), '--unsafe-host');
    const cancelled = await cli('cancel', '--task-id', contract.id);
    expect(cancelled.code).toBe(0);
    expect((cancelled.json as Json).phase).toBe('cancelled');

    world.setResponses(happyResponses());
    const resumed = await cli('resume', '--task-id', contract.id, '--unsafe-host');
    expect((resumed.json as Json).phase).toBe('cancelled');
    expect(world.calls()).toHaveLength(0);
  });

  it('publish oppretter PR når PR-opprettelsen feilet, og nekter å publisere to ganger', async () => {
    world.github.pullsStatus = 502;
    const contract = e2eContract('cli-publish');
    const run = await cli('run', '--task', world.contractFile(contract), '--unsafe-host');
    expect(run.code).toBe(0);
    expect((run.json as Json).phase).toBe('completed');
    expect(auditEvents(world, contract.id)).toContain('pr_creation_skipped');

    world.github.pullsStatus = 201;
    const published = await cli('publish', '--task-id', contract.id);
    expect(published.code).toBe(0);
    expect((published.json as Json).phase).toBe('pr_created');

    const again = await cli('publish', '--task-id', contract.id);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain('kan ikke publiseres');
  });

  it('publish med feil fra GitHub gir exit 1 og fase completed', async () => {
    world.github.pullsStatus = 502;
    const contract = e2eContract('cli-publish-fail');
    await cli('run', '--task', world.contractFile(contract), '--unsafe-host');
    const res = await cli('publish', '--task-id', contract.id);
    expect(res.code).toBe(1);
    expect((res.json as Json).phase).toBe('completed');
  });
});

describe('CLI: plan, review og verify alene', () => {
  it('plan skriver plan og validering uten å endre noe', async () => {
    const res = await cli(
      'plan',
      '--task',
      world.contractFile(e2eContract('cli-plan')),
      '--unsafe-host'
    );
    expect(res.code).toBe(0);
    const json = res.json as Json;
    expect(json.plan.filesExpectedToChange).toEqual(['notes/hello.md']);
    expect(json.validation.approved).toBe(true);
    expect(git(world.repo, 'status', '--porcelain')).toBe('');
  });

  it('review gir exit 0 ved godkjenning og 1 ved avvisning', async () => {
    const file = world.contractFile(e2eContract('cli-review'));
    // Gjennomgangen gjelder origin/main...HEAD: en gren med en commit.
    git(world.repo, 'checkout', '-q', '-b', 'feature');
    writeFile(world.repo, 'notes/hello.md', 'Hei fra agenten.\n');
    git(world.repo, 'add', 'notes/hello.md');
    git(world.repo, 'commit', '-q', '-m', 'hilsen');
    const ok = await cli('review', '--task', file, '--worktree', world.repo, '--unsafe-host');
    expect(ok.code).toBe(0);
    expect((ok.json as Json).approved).toBe(true);

    world.setResponses({
      ...happyResponses(),
      'claude:review': {
        structured: {
          approved: false,
          findings: [{ severity: 'major', file: null, summary: 'Mangler' }],
        },
      },
    });
    const bad = await cli('review', '--task', file, '--worktree', world.repo, '--unsafe-host');
    expect(bad.code).toBe(1);
    expect((bad.json as Json).findings[0].summary).toBe('Mangler');
  });

  it('verify kjører testkommandoene i mappen', async () => {
    const file = world.contractFile(e2eContract('cli-verify-only'));
    const missing = await cli('verify', '--task', file, '--worktree', world.repo, '--unsafe-host');
    expect(missing.code).toBe(1);
    expect((missing.json as Json).passed).toBe(false);

    // notes/hello.md med riktig innhold i arbeidskatalogen (ikke committet).
    writeFile(world.repo, 'notes/hello.md', 'Hei fra agenten.\n');
    const ok = await cli('verify', '--task', file, '--worktree', world.repo, '--unsafe-host');
    expect(ok.code).toBe(0);
    expect((ok.json as Json).passed).toBe(true);
  });
});

describe('CLI: audit verify', () => {
  it('finner en endret linje og oppgir linjenummeret', async () => {
    const contract = e2eContract('cli-audit');
    await cli('run', '--task', world.contractFile(contract), '--unsafe-host');
    const file = resolve(world.auditDir, `${contract.id}.jsonl`);
    const lines = readFileSync(file, 'utf8').split('\n');
    lines[2] = (lines[2] ?? '').replace(/"type":"([^"]+)"/, '"type":"$1_endret"');
    writeFileSync(file, lines.join('\n'));

    const all = await cli('audit', 'verify');
    expect(all.code).toBe(1);
    const res = await cli('audit', 'verify', '--file', file);
    expect(res.code).toBe(1);
    expect((res.json as Json)[0].ok).toBe(false);
    expect((res.json as Json)[0].issues[0].line).toBe(3);
  });

  it('ingen auditfiler eller en fil som mangler, gir exit 1', async () => {
    const none = await cli('audit', 'verify');
    expect(none.code).toBe(1);
    expect(none.stderr).toBe('Feil: Fant ingen auditfiler.\n');

    const missing = await cli('audit', 'verify', '--file', resolve(world.root, 'mangler.jsonl'));
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('Auditfilen finnes ikke');
  });
});

describe('CLI som egen prosess', () => {
  const exec = promisify(execFile);
  const tsx = resolve(PKG_ROOT, 'node_modules', '.bin', 'tsx');
  const entry = resolve(PKG_ROOT, 'src', 'cli.ts');

  it('run gir exit 0 og PR, og prosessen avslutter av seg selv', async () => {
    const contract = e2eContract('cli-process');
    const { stdout } = await exec(
      tsx,
      [entry, 'run', '--task', world.contractFile(contract), '--unsafe-host'],
      {
        env: { ...process.env, ...world.env },
        timeout: 60_000,
      }
    );
    expect((JSON.parse(stdout) as Json).phase).toBe('pr_created');
  });

  it('run-queue avbrutt med Ctrl-C fortsetter med samme kommando', async () => {
    const slow = { ...(happyResponses()['codex:implement'] as object), sleepMs: 30_000 };
    world.setResponses({ ...happyResponses(), 'codex:implement': slow });
    const files = ['int-a', 'int-b'].map((id) => world.contractFile(e2eContract(id)));
    const args = ['run-queue', '--unsafe-host', '--tasks', ...files];
    const child = spawn(process.execPath, ['--import', 'tsx', entry, ...args], {
      cwd: PKG_ROOT,
      env: { ...process.env, ...world.env },
      stdio: 'ignore',
    });
    const exited = new Promise<void>((done) => child.on('exit', () => done()));
    await expect
      .poll(() => world.calls().some((c) => c.key === 'codex:implement'), { timeout: 20_000 })
      .toBe(true);
    child.kill('SIGINT');
    await exited;

    world.setResponses(happyResponses());
    const again = await cli(...args);
    expect(again.code, again.stderr).toBe(0);
    expect((again.json as Json).tasks.map((t: Json) => [t.outcome, t.resumed])).toEqual([
      ['pr_created', true],
      ['pr_created', false],
    ]);
    // Planen fra den avbrutte kjøringen er lagret og lages ikke på nytt for int-a.
    expect(world.calls().filter((c) => c.key === 'claude:plan')).toHaveLength(1);
  });

  it('en forventet feil gir exit 1 og melding på stderr', async () => {
    const err = await exec(tsx, [entry, 'status', '--task-id', 'finnes-ikke'], {
      env: { ...process.env, ...world.env },
      timeout: 60_000,
    }).catch((e: unknown) => e as { code: number; stderr: string });
    expect('code' in err ? err.code : 0).toBe(1);
    expect('stderr' in err ? err.stderr : '').toBe(
      'Feil: Ingen lagret oppgave med id "finnes-ikke".\n'
    );
  });
});
