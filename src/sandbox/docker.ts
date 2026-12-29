import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { PKG_ROOT, type OrchestratorConfig } from '../config.js';
import { runCommand } from '../providers/exec.js';
import { gitCommonDir } from '../security/gitIntegrity.js';
import { assertCommandAllowed } from '../security/allowlist.js';
import {
  CONTAINER_AGENT_PASS_ENV,
  containerAgentEnv,
  dockerCliEnv,
  missingAgentCredential,
} from './env.js';
import { sanitizedGitConfig } from './gitConfig.js';
import {
  SandboxUnavailableError,
  type AgentCli,
  type Runner,
  type RunnerExecRequest,
} from './runner.js';
import type { ProviderInvocationResult } from '../types.js';

/** HOME i containeren: en tom tmpfs. */
export const CONTAINER_HOME = '/home/agent';
/** Nettverksaliaset og porten egress-proxyen har på det interne nettet. */
export const PROXY_ALIAS = 'egress';
export const PROXY_PORT = 3128;
const PROXY_SCRIPT_TARGET = '/opt/nokto/egress-proxy.mjs';

export const DEFAULT_SANDBOX_IMAGE = 'nokto-agent-sandbox:latest';
/** Verter agenten og verifiseringen når uten ekstra konfig: modell-API-ene og npm. */
export const DEFAULT_ALLOW_HOSTS: readonly string[] = [
  'api.anthropic.com',
  'api.openai.com',
  'registry.npmjs.org',
];

const LABEL_SANDBOX = 'nokto.sandbox';
const LABEL_TASK = 'nokto.task';

const HOST_ENTRY_RE =
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?$/;
const IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/;
const USER_RE = /^\d+(:\d+)?$/;

export interface SandboxSettings {
  dockerBin: string;
  image: string;
  /** Eksakte verter ("vert" = port 443, eller "vert:port"). */
  allowHosts: string[];
  /** Valgfri bedriftsproxy proxyen kjeder til (http://vert:port). */
  egressUpstream: string | undefined;
  /** Overstyrer bruker i containeren ("uid:gid"). Standard: orkestratorens egen. */
  user: string | undefined;
  pidsLimit: number;
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const v = env[name];
  return v !== undefined && v.trim() !== '' ? v.trim() : undefined;
}

/**
 * Leser sandbox-innstillingene fra miljøet:
 * AGENT_SANDBOX_IMAGE, AGENT_SANDBOX_DOCKER_BIN, AGENT_SANDBOX_ALLOW_HOSTS (kommaseparert,
 * legges til standardlisten), AGENT_SANDBOX_EGRESS_UPSTREAM, AGENT_SANDBOX_USER og
 * AGENT_SANDBOX_PIDS_LIMIT. Kaster SandboxUnavailableError ved ugyldige verdier.
 */
export function loadSandboxSettings(env: NodeJS.ProcessEnv = process.env): SandboxSettings {
  const image = envValue(env, 'AGENT_SANDBOX_IMAGE') ?? DEFAULT_SANDBOX_IMAGE;
  if (!IMAGE_RE.test(image)) {
    throw new SandboxUnavailableError(`Ugyldig AGENT_SANDBOX_IMAGE "${image}".`);
  }
  const extra = (envValue(env, 'AGENT_SANDBOX_ALLOW_HOSTS') ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h !== '');
  for (const h of extra) {
    const port = h.includes(':') ? Number(h.slice(h.lastIndexOf(':') + 1)) : 443;
    if (!HOST_ENTRY_RE.test(h) || port < 1 || port > 65535) {
      throw new SandboxUnavailableError(
        `Ugyldig vert i AGENT_SANDBOX_ALLOW_HOSTS: "${h}" (bare eksakte verter, ingen jokertegn).`
      );
    }
  }
  const user = envValue(env, 'AGENT_SANDBOX_USER');
  if (user !== undefined && !USER_RE.test(user)) {
    throw new SandboxUnavailableError(`Ugyldig AGENT_SANDBOX_USER "${user}" (forventet uid:gid).`);
  }
  const upstream = envValue(env, 'AGENT_SANDBOX_EGRESS_UPSTREAM');
  if (upstream !== undefined && !/^http:\/\/[^\s/]+(:\d+)?\/?$/.test(upstream)) {
    throw new SandboxUnavailableError(
      'Ugyldig AGENT_SANDBOX_EGRESS_UPSTREAM (forventet http://vert:port).'
    );
  }
  const pidsRaw = envValue(env, 'AGENT_SANDBOX_PIDS_LIMIT');
  const pidsLimit = pidsRaw === undefined ? 1024 : Number.parseInt(pidsRaw, 10);
  if (!Number.isFinite(pidsLimit) || pidsLimit < 16) {
    throw new SandboxUnavailableError(`Ugyldig AGENT_SANDBOX_PIDS_LIMIT "${pidsRaw ?? ''}".`);
  }
  return {
    dockerBin: envValue(env, 'AGENT_SANDBOX_DOCKER_BIN') ?? 'docker',
    image,
    allowHosts: [...new Set([...DEFAULT_ALLOW_HOSTS, ...extra])],
    egressUpstream: upstream,
    user,
    pidsLimit,
  };
}

export interface ContainerMount {
  source: string;
  target: string;
  readOnly: boolean;
}

export interface ContainerSpec {
  name: string;
  image: string;
  /** "uid:gid". */
  user: string;
  network: string;
  workdir: string;
  mounts: readonly ContainerMount[];
  /** Ikke-hemmelige verdier; står i argv. */
  env: Readonly<Record<string, string>>;
  /** Navn som får verdien fra docker-CLI-ens miljø (hemmeligheter står aldri i argv). */
  passEnv: readonly string[];
  labels: Readonly<Record<string, string>>;
  pidsLimit: number;
  command: readonly string[];
  stdin: boolean;
}

function assertMountPath(path: string): void {
  if (!isAbsolute(path) || /[,"\n\r\0]/.test(path)) {
    throw new SandboxUnavailableError(
      `Stien "${path}" kan ikke monteres i sandboxen (må være absolutt, uten komma, anførselstegn eller linjeskift).`
    );
  }
}

function mountArg(m: ContainerMount): string {
  assertMountPath(m.source);
  assertMountPath(m.target);
  return `type=bind,source=${m.source},target=${m.target}${m.readOnly ? ',readonly' : ''}`;
}

/**
 * Argumentene til `docker run` for ett kall i sandboxen (uten selve docker-binæren).
 * Ren funksjon, så hver sikkerhetsinnstilling kan testes uten Docker.
 */
export function buildContainerArgv(spec: ContainerSpec): string[] {
  if (!IMAGE_RE.test(spec.image))
    throw new SandboxUnavailableError(`Ugyldig image "${spec.image}".`);
  if (!USER_RE.test(spec.user)) throw new SandboxUnavailableError(`Ugyldig bruker "${spec.user}".`);
  if (spec.command.length === 0) throw new SandboxUnavailableError('Tom kommando.');
  assertMountPath(spec.workdir);

  const args = [
    'run',
    '--rm',
    '--pull',
    'never',
    '--name',
    spec.name,
    '--init',
    '--user',
    spec.user,
    '--read-only',
    '--tmpfs',
    '/tmp:rw,exec,nosuid,nodev,mode=1777',
    '--tmpfs',
    `${CONTAINER_HOME}:rw,exec,nosuid,nodev,mode=1777`,
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--pids-limit',
    String(spec.pidsLimit),
    '--network',
    spec.network,
    '--workdir',
    spec.workdir,
  ];
  for (const [k, v] of Object.entries(spec.labels)) args.push('--label', `${k}=${v}`);
  for (const k of Object.keys(spec.env).sort()) args.push('--env', `${k}=${spec.env[k] ?? ''}`);
  for (const name of spec.passEnv) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(name))
      throw new SandboxUnavailableError(`Ugyldig navn ${name}.`);
    args.push('--env', name);
  }
  for (const m of spec.mounts) args.push('--mount', mountArg(m));
  if (spec.stdin) args.push('--interactive');
  // Alt etter imaget er kommandoen i containeren; docker tolker ikke flagg der.
  args.push(spec.image, ...spec.command);
  return args;
}

/** Miljøet inne i containeren. Proxyen er eneste vei ut. */
export function containerEnv(purpose: 'agent' | 'verify'): Record<string, string> {
  const proxy = `http://${PROXY_ALIAS}:${PROXY_PORT}`;
  const noProxy = 'localhost,127.0.0.1,::1';
  const env: Record<string, string> = {
    HOME: CONTAINER_HOME,
    LANG: 'C.UTF-8',
    CI: '1',
    HTTPS_PROXY: proxy,
    HTTP_PROXY: proxy,
    https_proxy: proxy,
    http_proxy: proxy,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    NODE_USE_ENV_PROXY: '1',
  };
  if (purpose === 'agent') {
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
    env.DISABLE_AUTOUPDATER = '1';
  }
  return env;
}

interface DockerResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

async function docker(
  bin: string,
  args: string[],
  timeoutMs = 60_000,
  passEnv: readonly string[] = []
): Promise<DockerResult> {
  try {
    const res = await runCommand([bin, ...args], {
      cwd: tmpdir(),
      repoRoot: tmpdir(),
      timeoutMs,
      skipAllowlist: true,
      env: dockerCliEnv(passEnv),
    });
    return { ok: res.ok, stdout: res.stdout, stderr: res.stderr, exitCode: res.exitCode };
  } catch (err) {
    return {
      ok: false,
      stdout: '',
      stderr: err instanceof Error ? err.message : String(err),
      exitCode: null,
    };
  }
}

function short(text: string): string {
  return text.trim().split('\n').slice(-3).join(' ').slice(0, 300);
}

function shortId(taskId: string): string {
  return taskId.slice(0, 40).replace(/-+$/, '');
}

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Sjekker at docker-daemonen svarer og at imaget finnes lokalt. */
async function assertDockerReady(settings: SandboxSettings): Promise<string> {
  const version = await docker(settings.dockerBin, ['version', '--format', '{{.Server.Version}}']);
  if (!version.ok) {
    throw new SandboxUnavailableError(
      `Docker svarer ikke (${settings.dockerBin} version): ${short(version.stderr) || 'ukjent feil'}.`
    );
  }
  const image = await docker(settings.dockerBin, [
    'image',
    'inspect',
    '--format',
    '{{.Id}}',
    settings.image,
  ]);
  if (!image.ok) {
    throw new SandboxUnavailableError(
      `Sandbox-imaget ${settings.image} finnes ikke lokalt. Bygg det med "docker build -t ${settings.image} sandbox/".`
    );
  }
  return version.stdout.trim();
}

async function containerUser(settings: SandboxSettings): Promise<string> {
  if (settings.user !== undefined) return settings.user;
  // Rootless Docker: uid 0 i containeren er orkestratorens bruker på verten. Andre uid-er
  // blir subuid-er, og filene agenten skriver i worktreet ville fått feil eier.
  const info = await docker(settings.dockerBin, ['info', '--format', '{{json .SecurityOptions}}']);
  if (info.ok && info.stdout.includes('rootless')) return '0:0';
  const uid = process.getuid?.() ?? 1000;
  const gid = process.getgid?.() ?? 1000;
  return `${uid}:${gid}`;
}

async function removeLeftovers(settings: SandboxSettings, taskId: string): Promise<void> {
  const filter = `label=${LABEL_TASK}=${taskId}`;
  const ps = await docker(settings.dockerBin, ['ps', '-aq', '--filter', filter]);
  const ids = ps.stdout.split('\n').filter((l) => l.trim() !== '');
  if (ids.length > 0) await docker(settings.dockerBin, ['rm', '-f', ...ids]);
  const nets = await docker(settings.dockerBin, ['network', 'ls', '-q', '--filter', filter]);
  const netIds = nets.stdout.split('\n').filter((l) => l.trim() !== '');
  if (netIds.length > 0) await docker(settings.dockerBin, ['network', 'rm', ...netIds]);
}

/** `<cli> --version` i imaget, uten nett. Returnerer første linje, eller null. */
async function probeAgentVersion(
  settings: SandboxSettings,
  user: string,
  cli: AgentCli,
  labels: Record<string, string>
): Promise<string | null> {
  const args = buildContainerArgv({
    name: `nokto-probe-${cli}-${randomBytes(4).toString('hex')}`,
    image: settings.image,
    user,
    network: 'none',
    workdir: '/',
    mounts: [],
    env: { HOME: CONTAINER_HOME },
    passEnv: [],
    labels,
    pidsLimit: 64,
    command: [cli, '--version'],
    stdin: false,
  });
  const res = await docker(settings.dockerBin, args, 60_000);
  return res.ok ? (res.stdout.trim().split('\n')[0] ?? null) : null;
}

/** Feil fra Codex når dens egen Linux-sandbox (bubblewrap) ikke kan opprette navnerom. */
const CODEX_SANDBOX_ERROR_RE = /bwrap|bubblewrap/i;

/**
 * Årsaken til at Codex ikke kan kjøre kommandoer eller skrive filer i containeren, ellers null.
 *
 * Codex starter hver kommando og filendring under bubblewrap, som trenger brukernavnerom.
 * Dockers standard seccomp-profil blokkerer dem. Da svarer modellen med exit 0 uten å ha endret
 * noe, etter et betalt kall. `codex sandbox` prøver det samme uten modell og nett.
 *
 * Bare en gjenkjent sandboxfeil blokkerer. En annen feil (for eksempel en CLI-versjon uten
 * underkommandoen) sier ingenting om skriving, og stopper ikke Codex.
 */
async function probeCodexWriteBlocker(
  settings: SandboxSettings,
  user: string,
  labels: Record<string, string>
): Promise<string | null> {
  const args = buildContainerArgv({
    name: `nokto-probe-codex-write-${randomBytes(4).toString('hex')}`,
    image: settings.image,
    user,
    network: 'none',
    workdir: '/tmp',
    mounts: [],
    env: { HOME: CONTAINER_HOME },
    passEnv: [],
    labels,
    pidsLimit: 64,
    command: ['codex', 'sandbox', '-c', 'sandbox_mode="workspace-write"', '--', 'true'],
    stdin: false,
  });
  const res = await docker(settings.dockerBin, args, 60_000);
  return codexWriteBlocker(res);
}

/** Tolker resultatet av `codex sandbox`. Eksportert for test. */
export function codexWriteBlocker(res: { ok: boolean; stderr: string }): string | null {
  if (res.ok) return null;
  const line = res.stderr.split('\n').find((l) => CODEX_SANDBOX_ERROR_RE.test(l));
  if (line === undefined) return null;
  return `Codex kan ikke endre filer i containeren: Codex sin egen Linux-sandbox starter ikke (${line.trim().slice(0, 200)}). Codex kan fortsatt gjennomgå kode. Bruk claude som implementerer (constraints.allowedImplementers).`;
}

/** Fjerner et nettverk; containere som fortsatt er koblet til, kobles fra først. */
async function removeNetwork(bin: string, network: string): Promise<void> {
  if ((await docker(bin, ['network', 'rm', network], 30_000)).ok) return;
  const attached = await docker(bin, [
    'network',
    'inspect',
    '--format',
    '{{range .Containers}}{{.Name}}\n{{end}}',
    network,
  ]);
  if (!attached.ok) return; // finnes ikke lenger
  for (const name of attached.stdout.split('\n').filter((l) => l.trim() !== '')) {
    await docker(bin, ['network', 'disconnect', '--force', network, name], 30_000);
  }
  await docker(bin, ['network', 'rm', network], 30_000);
}

/**
 * Docker-sandboxen for én oppgave: et internt nettverk uten rute ut, en egress-proxy med
 * vertsallowlist som eneste vei ut, og én container per agent- eller verifiseringskall.
 */
export class DockerSandbox implements Runner {
  readonly kind = 'docker' as const;
  private closed = false;
  private agents: Set<AgentCli> | null = null;
  private versions: Partial<Record<AgentCli, Promise<string | null>>> = {};
  /** Resultatet av skriveproben for Codex, kjørt høyst én gang per sandbox. */
  private codexWrite: Promise<string | null> | undefined;

  private constructor(
    private readonly settings: SandboxSettings,
    private readonly taskId: string,
    readonly network: string,
    readonly egressNetwork: string,
    readonly proxyName: string,
    private readonly user: string,
    private readonly commonDir: string,
    private readonly scratch: string
  ) {}

  /**
   * Starter sandboxen for oppgaven. Rester fra en tidligere kjøring av samme oppgave
   * fjernes først (oppgavelåsen gjør at ingen annen kjøring bruker dem).
   */
  static async open(
    config: OrchestratorConfig,
    taskId: string,
    settings: SandboxSettings
  ): Promise<DockerSandbox> {
    await assertDockerReady(settings);
    const user = await containerUser(settings);
    const commonDir = await gitCommonDir(config);
    const gitConfig = await sanitizedGitConfig(commonDir);
    await removeLeftovers(settings, taskId);

    const scratch = mkdtempSync(resolve(tmpdir(), 'nokto-sandbox-'));
    writeFileSync(resolve(scratch, 'gitconfig'), gitConfig, { mode: 0o644 });

    const suffix = randomBytes(4).toString('hex');
    const id = shortId(taskId);
    const network = `nokto-${id}-${suffix}`;
    const egressNetwork = `nokto-${id}-out-${suffix}`;
    const proxyName = `nokto-${id}-egress-${suffix}`;
    const sandbox = new DockerSandbox(
      settings,
      taskId,
      network,
      egressNetwork,
      proxyName,
      user,
      commonDir,
      scratch
    );
    try {
      await sandbox.start();
    } catch (err) {
      await sandbox.close();
      throw err;
    }
    return sandbox;
  }

  private labels(): Record<string, string> {
    return { [LABEL_SANDBOX]: '1', [LABEL_TASK]: this.taskId };
  }

  private async start(): Promise<void> {
    const s = this.settings;
    const labelArgs = Object.entries(this.labels()).flatMap(([k, v]) => ['--label', `${k}=${v}`]);
    const net = await docker(s.dockerBin, [
      'network',
      'create',
      '--internal',
      ...labelArgs,
      this.network,
    ]);
    if (!net.ok) {
      throw new SandboxUnavailableError(
        `Kunne ikke opprette internt nettverk: ${short(net.stderr)}`
      );
    }
    // Eget nett for proxyens vei ut, så den ikke deler standard-bridge med andre containere.
    const out = await docker(s.dockerBin, ['network', 'create', ...labelArgs, this.egressNetwork]);
    if (!out.ok) {
      throw new SandboxUnavailableError(
        `Kunne ikke opprette nettverk for egress: ${short(out.stderr)}`
      );
    }

    const script = resolve(PKG_ROOT, 'sandbox', 'egress-proxy.mjs');
    if (!existsSync(script)) throw new SandboxUnavailableError(`Mangler ${script}.`);
    const proxyArgs = buildContainerArgv({
      name: this.proxyName,
      image: s.image,
      user: '65534:65534',
      network: this.egressNetwork,
      workdir: '/',
      mounts: [{ source: script, target: PROXY_SCRIPT_TARGET, readOnly: true }],
      env: { EGRESS_ALLOW: s.allowHosts.join(','), EGRESS_PORT: String(PROXY_PORT) },
      passEnv: s.egressUpstream !== undefined ? ['EGRESS_UPSTREAM'] : [],
      labels: this.labels(),
      pidsLimit: 256,
      command: ['node', PROXY_SCRIPT_TARGET],
      stdin: false,
    });
    // Kjør i bakgrunnen: "run" → "run --detach".
    proxyArgs.splice(1, 0, '--detach');
    const upstreamEnv =
      s.egressUpstream !== undefined ? { EGRESS_UPSTREAM: s.egressUpstream } : undefined;
    const proxy = await runCommand([s.dockerBin, ...proxyArgs], {
      cwd: tmpdir(),
      repoRoot: tmpdir(),
      timeoutMs: 60_000,
      skipAllowlist: true,
      env: { ...dockerCliEnv([]), ...upstreamEnv },
    });
    if (!proxy.ok) {
      throw new SandboxUnavailableError(`Egress-proxyen startet ikke: ${short(proxy.stderr)}`);
    }
    const connect = await docker(s.dockerBin, [
      'network',
      'connect',
      '--alias',
      PROXY_ALIAS,
      this.network,
      this.proxyName,
    ]);
    if (!connect.ok) {
      throw new SandboxUnavailableError(
        `Egress-proxyen kunne ikke kobles til nettverket: ${short(connect.stderr)}`
      );
    }
    for (let i = 0; i < 50; i++) {
      const logs = await docker(s.dockerBin, ['logs', this.proxyName], 10_000);
      if (logs.stderr.includes('egress-proxy listening')) return;
      if (logs.stderr.includes('egress-proxy feilet') || logs.stderr.includes('Error')) {
        throw new SandboxUnavailableError(`Egress-proxyen feilet: ${short(logs.stderr)}`);
      }
      await delay(200);
    }
    throw new SandboxUnavailableError('Egress-proxyen svarte ikke innen 10 sekunder.');
  }

  agentBin(cli: AgentCli): string {
    return cli;
  }

  async availableAgents(): Promise<Set<AgentCli>> {
    if (this.agents !== null) return this.agents;
    const found = new Set<AgentCli>();
    for (const cli of ['claude', 'codex'] as const) {
      if ((await this.agentVersion(cli)) !== null) found.add(cli);
    }
    this.agents = found;
    return found;
  }

  /** Versjonen av en agent-CLI i imaget, probet én gang per sandbox (P1-4). */
  agentVersion(cli: AgentCli): Promise<string | null> {
    const cached = this.versions[cli];
    if (cached !== undefined) return cached;
    const probe = probeAgentVersion(this.settings, this.user, cli, this.labels()).catch(() => null);
    this.versions[cli] = probe;
    return probe;
  }

  /** Containeren har tom HOME, så en nøkkel i miljøet er eneste innlogging. */
  credentialBlocker(cli: AgentCli): string | null {
    return missingAgentCredential(cli);
  }

  /** Probet én gang per sandbox. Claude har ingen egen sandbox som kan stoppe skriving. */
  async writeBlocker(cli: AgentCli): Promise<string | null> {
    if (cli !== 'codex') return null;
    this.codexWrite ??= probeCodexWriteBlocker(this.settings, this.user, this.labels()).catch(
      () => null
    );
    return this.codexWrite;
  }

  async exec(req: RunnerExecRequest): Promise<ProviderInvocationResult> {
    if (this.closed) throw new SandboxUnavailableError('Sandboxen er stengt.');
    if (req.purpose === 'verify') {
      // Samme allowlist som på verten (S3–S5), før noe sendes til containeren.
      assertCommandAllowed(req.argv, { cwd: req.cwd, repoRoot: req.cwd });
    }
    if (!isAbsolute(req.cwd) || !existsSync(req.cwd) || !statSync(req.cwd).isDirectory()) {
      throw new SandboxUnavailableError(`Arbeidskatalogen ${req.cwd} finnes ikke.`);
    }

    const mounts: ContainerMount[] = [
      { source: req.cwd, target: req.cwd, readOnly: req.readOnly === true },
      { source: this.commonDir, target: this.commonDir, readOnly: true },
      {
        source: resolve(this.scratch, 'gitconfig'),
        target: resolve(this.commonDir, 'config'),
        readOnly: true,
      },
      ...(req.writableDirs ?? []).map((d) => ({ source: d, target: d, readOnly: false })),
    ];
    const agentVars = containerAgentEnv();
    const passEnv =
      req.purpose === 'agent'
        ? CONTAINER_AGENT_PASS_ENV.filter((n) => (agentVars[n] ?? '') !== '')
        : [];
    const name = `nokto-${shortId(this.taskId)}-${req.purpose}-${randomBytes(4).toString('hex')}`;
    const args = buildContainerArgv({
      name,
      image: this.settings.image,
      user: this.user,
      network: this.network,
      workdir: req.cwd,
      mounts,
      env: containerEnv(req.purpose),
      passEnv,
      labels: this.labels(),
      pidsLimit: this.settings.pidsLimit,
      command: req.argv,
      stdin: req.input !== undefined,
    });

    try {
      return await runCommand([this.settings.dockerBin, ...args], {
        cwd: req.cwd,
        repoRoot: req.cwd,
        timeoutMs: req.timeoutMs,
        skipAllowlist: true,
        env: dockerCliEnv(passEnv, agentVars),
        ...(req.input !== undefined ? { input: req.input } : {}),
        ...(req.signal !== undefined ? { signal: req.signal } : {}),
      });
    } finally {
      // Ved timeout eller avbrudd dør docker-CLI-en, men containeren kan leve videre.
      await docker(this.settings.dockerBin, ['rm', '-f', name], 30_000);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await docker(this.settings.dockerBin, ['rm', '-f', this.proxyName], 30_000);
    await removeNetwork(this.settings.dockerBin, this.network);
    await removeNetwork(this.settings.dockerBin, this.egressNetwork);
    rmSync(this.scratch, { recursive: true, force: true });
  }
}

export interface SandboxReport {
  available: boolean;
  dockerVersion: string | null;
  image: string;
  imagePresent: boolean;
  allowHosts: string[];
  agents: Record<AgentCli, string | null>;
  /** Hvorfor en agent-CLI ikke kan logge inn i sandboxen (nøkkel mangler), ellers null. */
  credentialBlocker: Record<AgentCli, string | null>;
  /** Hvorfor Codex ikke kan implementere i sandboxen, eller null når ingenting er kjent. */
  codexWriteBlocker: string | null;
  detail: string;
}

/** For `doctor`: Docker, image og agent-CLI-ene i imaget. Endrer ingenting. */
export async function inspectSandbox(env: NodeJS.ProcessEnv = process.env): Promise<SandboxReport> {
  const credentialBlocker = {
    claude: missingAgentCredential('claude', env),
    codex: missingAgentCredential('codex', env),
  };
  let settings: SandboxSettings;
  try {
    settings = loadSandboxSettings(env);
  } catch (err) {
    return {
      available: false,
      dockerVersion: null,
      image: envValue(env, 'AGENT_SANDBOX_IMAGE') ?? DEFAULT_SANDBOX_IMAGE,
      imagePresent: false,
      allowHosts: [],
      agents: { claude: null, codex: null },
      credentialBlocker,
      codexWriteBlocker: null,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
  const report: SandboxReport = {
    available: false,
    dockerVersion: null,
    image: settings.image,
    imagePresent: false,
    allowHosts: settings.allowHosts,
    agents: { claude: null, codex: null },
    credentialBlocker,
    codexWriteBlocker: null,
    detail: '',
  };
  try {
    report.dockerVersion = await assertDockerReady(settings);
    report.imagePresent = true;
  } catch (err) {
    const version = await docker(settings.dockerBin, [
      'version',
      '--format',
      '{{.Server.Version}}',
    ]);
    report.dockerVersion = version.ok ? version.stdout.trim() : null;
    report.detail = `${err instanceof Error ? err.message : String(err)} Uten sandbox krever "run" og "resume" --unsafe-host.`;
    return report;
  }
  const user = await containerUser(settings);
  for (const cli of ['claude', 'codex'] as const) {
    report.agents[cli] = await probeAgentVersion(settings, user, cli, { [LABEL_SANDBOX]: '1' });
  }
  if (report.agents.codex !== null) {
    report.codexWriteBlocker = await probeCodexWriteBlocker(settings, user, {
      [LABEL_SANDBOX]: '1',
    });
  }
  report.available = true;
  report.detail =
    report.agents.claude === null && report.agents.codex === null
      ? 'Imaget har verken claude eller codex: implementering i sandbox vil feile.'
      : (report.codexWriteBlocker ?? 'ok');
  return report;
}
