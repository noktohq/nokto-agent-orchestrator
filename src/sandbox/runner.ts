import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { runCommand } from '../providers/exec.js';
import { runDoctor } from '../providers/detect.js';
import { agentEnv, verifyEnv } from './env.js';
import { DockerSandbox, loadSandboxSettings } from './docker.js';
import type { AuditLog } from '../audit.js';
import type { OrchestratorConfig } from '../config.js';
import type { ProviderInvocationResult } from '../types.js';

/**
 * Hvor implementereren og verifiseringskommandoene kjører.
 *
 * - `docker`: én container per kall, der bare worktreet er skrivbart, HOME er tom, repoets
 *   git-katalog er skrivebeskyttet (med sanert konfig) og all utgående trafikk går gjennom
 *   en egress-proxy med vertsallowlist. Standard.
 * - `host`: direkte på verten med allowlist-miljø. Ingen isolasjon av filsystem eller nett.
 *   Krever eksplisitt `--unsafe-host` / `unsafeHost`, og auditeres som `sandbox_disabled`.
 *
 * Planlegger og gjennomgang kjører alltid på verten, i lese-/planmodus (se SECURITY.md).
 */
export type RunnerKind = 'docker' | 'host';
export type AgentCli = 'claude' | 'codex';

export interface RunnerExecRequest {
  /** `agent`: en agent-CLI. `verify`: en kommando fra kontraktens testRequirements. */
  purpose: 'agent' | 'verify';
  argv: readonly string[];
  /** Worktreet. Eneste katalog fra verten som er skrivbar i sandboxen. */
  cwd: string;
  timeoutMs: number;
  /** Ekstra kataloger som skal være skrivbare (f.eks. katalogen for Codex' resultatfil). */
  writableDirs?: readonly string[];
  input?: string;
}

export interface Runner {
  readonly kind: RunnerKind;
  /** Binæren for en agent-CLI: navnet i imaget i containeren, konfigurert sti på verten. */
  agentBin(cli: AgentCli, hostBin: string): string;
  /** Agent-CLI-ene som faktisk finnes der runneren kjører. */
  availableAgents(): Promise<Set<AgentCli>>;
  /**
   * Kjører et kall. `verify`-kommandoer går alltid gjennom kommando-allowlisten først;
   * agent-CLI-er gjør ikke (de er ikke i den).
   */
  exec(req: RunnerExecRequest): Promise<ProviderInvocationResult>;
  /** Rydder opp (nettverk, proxy, midlertidige kataloger). Kan kalles flere ganger. */
  close(): Promise<void>;
}

/** Sandboxen kan ikke startes (Docker mangler, image mangler, nettverk feilet). */
export class SandboxUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxUnavailableError';
  }
}

/** Kjører på verten. Bare med `--unsafe-host`. */
export class HostRunner implements Runner {
  readonly kind = 'host' as const;
  private home: string | null = null;

  constructor(private readonly config: OrchestratorConfig) {}

  agentBin(_cli: AgentCli, hostBin: string): string {
    return hostBin;
  }

  async availableAgents(): Promise<Set<AgentCli>> {
    const report = await runDoctor(this.config);
    const out = new Set<AgentCli>();
    for (const r of report) {
      if (r.available && (r.provider === 'claude' || r.provider === 'codex')) out.add(r.provider);
    }
    return out;
  }

  async exec(req: RunnerExecRequest): Promise<ProviderInvocationResult> {
    const base = {
      cwd: req.cwd,
      repoRoot: req.cwd,
      timeoutMs: req.timeoutMs,
      ...(req.input !== undefined ? { input: req.input } : {}),
    };
    if (req.purpose === 'verify') {
      // runCommand håndhever allowlisten (S3–S5) før spawn.
      return runCommand(req.argv, { ...base, env: verifyEnv(this.verifyHome()) });
    }
    return runCommand(req.argv, { ...base, skipAllowlist: true, env: agentEnv() });
  }

  private verifyHome(): string {
    if (this.home === null) this.home = mkdtempSync(resolve(tmpdir(), 'nokto-verify-home-'));
    return this.home;
  }

  async close(): Promise<void> {
    if (this.home !== null) rmSync(this.home, { recursive: true, force: true });
    this.home = null;
  }
}

export interface OpenRunnerOptions {
  /** Kjør implementerer og verifisering på verten uten sandbox. Auditeres. */
  unsafeHost?: boolean;
}

/**
 * Åpner runneren for én oppgave. Uten `unsafeHost` er det Docker-sandboxen eller ingenting:
 * kan den ikke startes, kastes SandboxUnavailableError (fail closed).
 */
export async function openRunner(
  config: OrchestratorConfig,
  taskId: string,
  opts: OpenRunnerOptions = {},
  audit?: AuditLog
): Promise<Runner> {
  if (opts.unsafeHost === true) {
    audit?.record('sandbox_disabled', taskId, {
      runner: 'host',
      reason: 'unsafeHost: implementerer og verifisering kjører på verten uten isolasjon',
    });
    return new HostRunner(config);
  }
  try {
    const settings = loadSandboxSettings();
    const sandbox = await DockerSandbox.open(config, taskId, settings);
    audit?.record('sandbox_ready', taskId, {
      runner: 'docker',
      image: settings.image,
      network: sandbox.network,
      allowHosts: settings.allowHosts,
    });
    return sandbox;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    audit?.record('sandbox_unavailable', taskId, { runner: 'docker', reason });
    throw new SandboxUnavailableError(
      `Sandboxen kunne ikke startes: ${reason} Kjør "doctor" for detaljer. ` +
        '--unsafe-host (MCP: unsafeHost) kjører implementerer og verifisering på verten uten isolasjon.'
    );
  }
}
