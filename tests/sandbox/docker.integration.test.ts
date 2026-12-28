/**
 * Akseptansetester for P0-2 mot ekte Docker. Opt-in: NOKTO_SANDBOX_DOCKER=1, med imaget i
 * AGENT_SANDBOX_IMAGE (standard nokto-agent-sandbox:latest; et vanlig node:22-image med git
 * holder for disse testene). Kjøres i CI-jobben "sandbox".
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DockerSandbox, loadSandboxSettings } from '../../src/sandbox/docker.js';
import { runVerify } from '../../src/orchestrator/verifier.js';
import type { OrchestratorConfig } from '../../src/config.js';
import type { TaskContract } from '../../src/types.js';

const enabled = process.env.NOKTO_SANDBOX_DOCKER === '1';
const image = process.env.AGENT_SANDBOX_IMAGE ?? 'nokto-agent-sandbox:latest';
const dockerBin = process.env.AGENT_SANDBOX_DOCKER_BIN ?? 'docker';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Oppsett',
  GIT_AUTHOR_EMAIL: 'oppsett@test.local',
  GIT_COMMITTER_NAME: 'Oppsett',
  GIT_COMMITTER_EMAIL: 'oppsett@test.local',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV }).trim();
}

function dockerOut(...args: string[]): string {
  return execFileSync(dockerBin, args, { encoding: 'utf8' }).trim();
}

const PROBE_HOME = `
const fs = require('fs'), os = require('os');
const out = { home: os.homedir(), homeEntries: fs.readdirSync(os.homedir()) };
for (const p of [process.argv[2], os.homedir() + '/.config/gh/hosts.yml']) {
  try { fs.readFileSync(p); out[p] = 'lest'; } catch (e) { out[p] = e.code; }
}
process.stdout.write(JSON.stringify(out));
`;

const PROBE_NET = `
const net = require('net');
const proxy = new URL(process.env.HTTPS_PROXY);
function via(target, payload) {
  return new Promise((done) => {
    const s = net.connect(Number(proxy.port), proxy.hostname);
    let buf = '';
    let stage = 'head';
    s.setTimeout(5000, () => { s.destroy(); done({ status: 'timeout' }); });
    s.on('error', (e) => done({ status: e.code }));
    s.on('connect', () => s.write('CONNECT ' + target + ' HTTP/1.1\\r\\nHost: ' + target + '\\r\\n\\r\\n'));
    s.on('data', (d) => {
      buf += d.toString();
      if (stage === 'head' && buf.includes('\\r\\n\\r\\n')) {
        const status = buf.split(' ')[1];
        if (status !== '200' || !payload) { s.destroy(); return done({ status }); }
        stage = 'echo'; buf = ''; s.write(payload);
      } else if (stage === 'echo' && buf.length >= payload.length) {
        s.destroy(); done({ status: '200', echo: buf });
      }
    });
  });
}
function direct(host, port) {
  return new Promise((done) => {
    const s = net.connect(port, host);
    s.setTimeout(3000, () => { s.destroy(); done('timeout'); });
    s.on('error', (e) => done(e.code));
    s.on('connect', () => { s.destroy(); done('connected'); });
  });
}
(async () => {
  const out = {
    denied: await via('example.com:443'),
    wrongPort: await via('allowed.test:443'),
    allowed: await via('allowed.test:8443', 'ping'),
    directIp: await direct('1.1.1.1', 443),
    directTarget: await direct('allowed.test', 8443),
  };
  process.stdout.write(JSON.stringify(out));
})();
`;

const PROBE_ENV = `process.stdout.write(JSON.stringify(process.env));`;

const PROBE_WRITE = `
const fs = require('fs');
const out = {};
for (const p of process.argv.slice(2)) {
  try { fs.writeFileSync(p, 'x'); out[p] = 'ok'; } catch (e) { out[p] = e.code; }
}
process.stdout.write(JSON.stringify(out));
`;

const ECHO_SERVER = `require('net').createServer((s) => s.pipe(s)).listen(8443, () => console.log('ready'));`;

function verifyContract(commands: string[]): TaskContract {
  return {
    id: 'sandbox-it',
    testRequirements: { commands, mustPass: true },
    constraints: { timeoutMinutes: 1 },
  } as TaskContract;
}

describe.skipIf(!enabled)('Docker-sandbox mot ekte Docker (NOKTO_SANDBOX_DOCKER=1)', () => {
  const task = `sandbox-it-${randomBytes(3).toString('hex')}`;
  const target = `nokto-it-target-${randomBytes(3).toString('hex')}`;
  let dir: string;
  let repo: string;
  let wt: string;
  let commonDir: string;
  let hostGhFile: string;
  let sandbox: DockerSandbox;
  const saved: Record<string, string | undefined> = {};

  const secrets: Record<string, string> = {
    AWS_SECRET_ACCESS_KEY: 'aws-' + 'hemmelig',
    DATABASE_URL: 'postgres://u:' + 'p@db/x',
    FOO_API_KEY: 'foo-' + 'hemmelig',
    GITHUB_TOKEN: 'gh-' + 'hemmelig',
    ANTHROPIC_API_KEY: 'sk-ant-' + 'falsk-test',
  };

  beforeAll(async () => {
    dir = mkdtempSync(resolve(tmpdir(), 'nokto-sandbox-it-'));
    repo = resolve(dir, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '--initial-branch=main');
    writeFileSync(resolve(repo, 'a.txt'), 'a\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'base');
    // Legitimasjon i repoets konfig, slik GitHub Actions og token-URL-er legger den.
    git(
      repo,
      'remote',
      'add',
      'origin',
      'https://x-access-token:' + 'ghs_falsk@github.com/o/r.git'
    );
    git(
      repo,
      'config',
      'http.https://github.com/.extraheader',
      'AUTHORIZATION: basic ' + 'ZmFsc2s='
    );
    wt = resolve(dir, 'wt');
    git(repo, 'worktree', 'add', '-b', 'agent/it-1', wt, 'HEAD');
    commonDir = resolve(repo, '.git');

    const home = resolve(dir, 'home');
    mkdirSync(resolve(home, '.config', 'gh'), { recursive: true });
    hostGhFile = resolve(home, '.config', 'gh', 'hosts.yml');
    writeFileSync(hostGhFile, 'github.com:\n  oauth_token: falsk\n');

    for (const [k, v] of Object.entries({ ...secrets, HOME: home })) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }

    writeFileSync(resolve(wt, 'probe-home.cjs'), PROBE_HOME);
    writeFileSync(resolve(wt, 'probe-net.cjs'), PROBE_NET);
    writeFileSync(resolve(wt, 'probe-env.cjs'), PROBE_ENV);
    writeFileSync(resolve(wt, 'probe-write.cjs'), PROBE_WRITE);

    const settings = loadSandboxSettings({
      AGENT_SANDBOX_IMAGE: image,
      AGENT_SANDBOX_DOCKER_BIN: dockerBin,
      AGENT_SANDBOX_ALLOW_HOSTS: 'allowed.test:8443',
    });
    sandbox = await DockerSandbox.open({ repoRoot: repo } as OrchestratorConfig, task, settings);

    // Et "tillatt" mål på proxyens side av nettet. Agenten kan bare nå det via proxyen.
    dockerOut(
      'run',
      '-d',
      '--rm',
      '--pull',
      'never',
      '--name',
      target,
      '--network',
      sandbox.egressNetwork,
      '--network-alias',
      'allowed.test',
      image,
      'node',
      '-e',
      ECHO_SERVER
    );
    for (let i = 0; i < 50 && !dockerOut('logs', target).includes('ready'); i++) {
      await new Promise((r) => setTimeout(r, 200));
    }
  }, 180_000);

  afterAll(async () => {
    try {
      execFileSync(dockerBin, ['rm', '-f', target], { stdio: 'ignore' });
    } catch {
      // allerede borte
    }
    await sandbox?.close();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  async function probe(
    purpose: 'agent' | 'verify',
    argv: string[]
  ): Promise<Record<string, unknown>> {
    const res = await sandbox.exec({ purpose, argv, cwd: wt, timeoutMs: 60_000 });
    expect(res.exitCode, res.stderr).toBe(0);
    return JSON.parse(res.stdout) as Record<string, unknown>;
  }

  it('vertens gh-legitimasjon finnes ikke i sandboxen; HOME er tom', async () => {
    const out = await probe('verify', ['node', 'probe-home.cjs', hostGhFile]);
    expect(readFileSync(hostGhFile, 'utf8')).toContain('oauth_token');
    expect(out[hostGhFile]).toBe('ENOENT');
    expect(out['/home/agent/.config/gh/hosts.yml']).toBe('ENOENT');
    expect(out.home).toBe('/home/agent');
    expect(out.homeEntries).toEqual([]);
  }, 60_000);

  it('ikke-tillatt vert og port avvises; tillatt vert nås bare via proxyen', async () => {
    const out = await probe('verify', ['node', 'probe-net.cjs']);
    expect(out.denied).toEqual({ status: '403' });
    expect(out.wrongPort).toEqual({ status: '403' });
    expect(out.allowed).toEqual({ status: '200', echo: 'ping' });
    expect(out.directIp).not.toBe('connected');
    expect(out.directTarget).not.toBe('connected');
  }, 60_000);

  it('AWS_*, DATABASE_URL og *_API_KEY finnes ikke; leverandørnøkkelen bare hos agenten', async () => {
    const verifyEnv = await probe('verify', ['node', 'probe-env.cjs']);
    const agentEnv = await probe('agent', ['node', 'probe-env.cjs']);
    for (const name of ['AWS_SECRET_ACCESS_KEY', 'DATABASE_URL', 'FOO_API_KEY', 'GITHUB_TOKEN']) {
      expect(verifyEnv[name]).toBeUndefined();
      expect(agentEnv[name]).toBeUndefined();
    }
    expect(verifyEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(agentEnv.ANTHROPIC_API_KEY).toBe(secrets.ANTHROPIC_API_KEY);
    expect(verifyEnv.CI).toBe('1');
  }, 60_000);

  it('git i sandboxen ser ingen remote eller legitimasjon, og kan verken committe eller pushe', async () => {
    const run = (argv: string[]) =>
      sandbox.exec({ purpose: 'agent', argv, cwd: wt, timeoutMs: 60_000 });

    const status = await run(['git', 'status', '--porcelain']);
    expect(status.exitCode, status.stderr).toBe(0);

    const config = await run(['git', 'config', '--list', '--show-origin']);
    expect(config.stdout).not.toMatch(/ghs_falsk|extraheader|remote\.origin/i);

    const remotes = await run(['git', 'remote', '-v']);
    expect(remotes.stdout.trim()).toBe('');

    const commit = await run([
      'git',
      '-c',
      'user.name=a',
      '-c',
      'user.email=a@b',
      'commit',
      '--allow-empty',
      '-m',
      'fra sandbox',
    ]);
    expect(commit.exitCode).not.toBe(0);
    expect(commit.stderr).toMatch(/read-only file system/i);

    const push = await run(['git', 'push', 'https://github.com/o/r.git', 'HEAD:refs/heads/x']);
    expect(push.exitCode).not.toBe(0);
    expect(git(repo, 'rev-list', '--count', 'agent/it-1')).toBe('1');
  }, 120_000);

  it('skriving i worktreet vises på verten; skriving utenfor feiler', async () => {
    const inside = resolve(wt, 'fra-container.txt');
    const out = await probe('verify', [
      'node',
      'probe-write.cjs',
      inside,
      '/etc/nokto',
      '/usr/local/nokto',
      resolve(commonDir, 'nokto'),
      resolve(commonDir, 'config'),
      resolve(commonDir, 'refs', 'heads', 'agent', 'it-1'),
    ]);
    expect(out[inside]).toBe('ok');
    expect(readFileSync(inside, 'utf8')).toBe('x');
    for (const p of Object.keys(out).filter((p) => p !== inside)) {
      expect(['EROFS', 'EACCES'], p).toContain(out[p]);
    }
  }, 60_000);

  it('verifisering via runVerify kjører i sandboxen og bruker allowlisten', async () => {
    const config = { repoRoot: repo } as OrchestratorConfig;
    const ok = await runVerify(config, verifyContract(['node probe-env.cjs']), wt, sandbox);
    expect(ok.passed).toBe(true);
    const env = JSON.parse(ok.commands[0]?.stdoutTail ?? '{}') as Record<string, string>;
    expect(env.HOME).toBe('/home/agent');

    const blocked = await runVerify(config, verifyContract(['node -e 1']), wt, sandbox);
    expect(blocked.passed).toBe(false);
    expect(blocked.commands[0]?.stderrTail).toMatch(/S4/);
  }, 60_000);

  it('writeBlocker for Codex stemmer med om Codex sin egen sandbox kan skrive i worktreet', async (t) => {
    if ((await sandbox.agentVersion('codex')) === null) return t.skip();
    const target = resolve(wt, 'fra-codex-sandbox.txt');
    const res = await sandbox.exec({
      purpose: 'agent',
      argv: ['codex', 'sandbox', '-c', 'sandbox_mode="workspace-write"', '--', 'touch', target],
      cwd: wt,
      timeoutMs: 60_000,
    });
    const wrote = existsSync(target);
    rmSync(target, { force: true });
    expect((await sandbox.writeBlocker('codex')) === null, res.stderr).toBe(wrote);
    expect(await sandbox.writeBlocker('claude')).toBeNull();
  }, 90_000);

  it('timeout fjerner containeren', async () => {
    const res = await sandbox.exec({
      purpose: 'agent',
      argv: ['node', '-e', 'setTimeout(() => {}, 120000)'],
      cwd: wt,
      timeoutMs: 1500,
    });
    expect(res.timedOut).toBe(true);
    const left = dockerOut('ps', '-aq', '--filter', `label=nokto.task=${task}`)
      .split('\n')
      .filter((l) => l !== '');
    expect(left).toHaveLength(1); // bare proxyen
  }, 60_000);

  it('readOnly: planlegger og gjennomgang ser worktreet, men kan ikke skrive i det', async () => {
    const target = resolve(wt, 'fra-leserolle.txt');
    const res = await sandbox.exec({
      purpose: 'agent',
      argv: [
        'node',
        '-e',
        `const fs=require('fs');console.log(fs.readFileSync('probe-env.cjs','utf8').length>0);` +
          `try{fs.writeFileSync(${JSON.stringify(target)},'x');console.log('skrev')}catch(e){console.log(e.code)}`,
      ],
      cwd: wt,
      timeoutMs: 60_000,
      readOnly: true,
    });
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stdout.trim().split('\n')).toEqual(['true', 'EROFS']);
    expect(existsSync(target)).toBe(false);

    // Planleggeren kjører med repo-roten som arbeidskatalog, også skrivebeskyttet.
    const atRoot = await sandbox.exec({
      purpose: 'agent',
      argv: [
        'node',
        '-e',
        `const fs=require('fs');console.log(fs.existsSync('.git'));` +
          `try{fs.writeFileSync('fra-planlegger.txt','x');console.log('skrev')}catch(e){console.log(e.code)}`,
      ],
      cwd: repo,
      timeoutMs: 60_000,
      readOnly: true,
    });
    expect(atRoot.exitCode, atRoot.stderr).toBe(0);
    expect(atRoot.stdout.trim().split('\n')).toEqual(['true', 'EROFS']);
    expect(existsSync(resolve(repo, 'fra-planlegger.txt'))).toBe(false);
  }, 60_000);

  it('input går til agenten på stdin, også over grensen for ett argument (128 KiB)', async () => {
    const input = 'p'.repeat(300_000);
    const res = await sandbox.exec({
      purpose: 'agent',
      argv: [
        'node',
        '-e',
        `let n=0;process.stdin.on('data',d=>n+=d.length).on('end',()=>console.log(n))`,
      ],
      cwd: wt,
      timeoutMs: 60_000,
      readOnly: true,
      input,
    });
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stdout.trim()).toBe(String(input.length));
  }, 60_000);

  it('avbrudd (kansellering) stopper kallet og fjerner containeren', async () => {
    const ac = new AbortController();
    const started = Date.now();
    const pending = sandbox.exec({
      purpose: 'agent',
      argv: ['node', '-e', 'setTimeout(() => {}, 120000)'],
      cwd: wt,
      timeoutMs: 120_000,
      signal: ac.signal,
    });
    setTimeout(() => ac.abort(), 1500);
    const res = await pending;
    expect(res.aborted).toBe(true);
    expect(res.ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(60_000);
    const left = dockerOut('ps', '-aq', '--filter', `label=nokto.task=${task}`)
      .split('\n')
      .filter((l) => l !== '');
    expect(left).toHaveLength(1); // bare proxyen
  }, 90_000);

  it('close fjerner proxy og begge nettverkene, også med fremmede endepunkter koblet til', async () => {
    // Målcontaineren står fortsatt koblet til egress-nettet.
    expect(dockerOut('ps', '-q', '--filter', `name=${target}`)).not.toBe('');
    await sandbox.close();
    expect(dockerOut('ps', '-aq', '--filter', `label=nokto.task=${task}`)).toBe('');
    expect(dockerOut('network', 'ls', '-q', '--filter', `label=nokto.task=${task}`)).toBe('');
  }, 60_000);
});
