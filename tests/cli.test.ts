import { execFile } from 'node:child_process';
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
