import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { runCommand } from '../providers/exec.js';

/**
 * gitleaks som andre lag i hemmelighetsporten, etter orkestratorens egne mønstre
 * (secretScan.ts). Samme tekst skannes: hver commit i agentgrenen med patch, melding og
 * forfatter (`git log -p`), før gjennomgang og før push.
 *
 * - `gitleaks stdin` med en egen konfig som bare utvider gitleaks' standardregler. Repoets
 *   `.gitleaks.toml` og `.gitleaksignore` brukes ikke: kjøringen skjer i en tom katalog, og
 *   agenten kan ha skrevet i repoets filer.
 * - `--ignore-gitleaks-allow`: en `gitleaks:allow`-kommentar agenten har skrevet, demper
 *   ingenting.
 * - `--redact`: rapporten inneholder aldri selve verdien. Bare regel-id-ene brukes videre.
 *
 * AGENT_GITLEAKS styrer laget: `auto` (standard) bruker gitleaks når binæren finnes,
 * `required` stopper oppgaven når den mangler eller feiler, `off` slår laget av.
 * AGENT_GITLEAKS_BIN overstyrer binæren (standard `gitleaks` fra PATH).
 */
export type GitleaksMode = 'off' | 'auto' | 'required';

export class GitleaksError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitleaksError';
  }
}

export function gitleaksMode(env: NodeJS.ProcessEnv = process.env): GitleaksMode {
  const raw = (env.AGENT_GITLEAKS ?? 'auto').trim().toLowerCase();
  if (raw === 'off' || raw === 'auto' || raw === 'required') return raw;
  throw new GitleaksError(`AGENT_GITLEAKS må være off, auto eller required (fikk "${raw}").`);
}

export function gitleaksBin(env: NodeJS.ProcessEnv = process.env): string {
  const bin = env.AGENT_GITLEAKS_BIN?.trim();
  return bin !== undefined && bin !== '' ? bin : 'gitleaks';
}

export interface GitleaksScan {
  /** `clean`: kjørt uten funn. `findings`: funn. `skipped`: ikke kjørt (av, eller mangler i auto). */
  status: 'clean' | 'findings' | 'skipped';
  /** Regel-id-ene som traff, uten verdier. */
  ruleIds: string[];
  detail: string;
}

const CONFIG = '[extend]\nuseDefault = true\n';
/** Exit-koden vi ber gitleaks bruke ved funn, så den skilles fra feil (exit 1). */
const LEAKS_EXIT_CODE = 2;
const TIMEOUT_MS = 120_000;

/**
 * Skanner `text` med gitleaks. Kaster GitleaksError når gitleaks er påkrevd og mangler,
 * eller når kjøringen feiler og laget ikke er av. I `auto` hoppes laget bare over når
 * binæren ikke finnes; en binær som finnes, men feiler, stopper oppgaven (fail closed).
 */
export async function scanTextWithGitleaks(
  text: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<GitleaksScan> {
  const mode = gitleaksMode(env);
  if (mode === 'off') return { status: 'skipped', ruleIds: [], detail: 'AGENT_GITLEAKS=off' };

  const dir = mkdtempSync(resolve(tmpdir(), 'nokto-gitleaks-'));
  try {
    const config = resolve(dir, 'gitleaks.toml');
    writeFileSync(config, CONFIG);
    const res = await runCommand(
      [
        gitleaksBin(env),
        'stdin',
        '--config',
        config,
        '--no-banner',
        '--report-format',
        'json',
        '--report-path',
        '-',
        '--redact',
        '--ignore-gitleaks-allow',
        '--exit-code',
        String(LEAKS_EXIT_CODE),
        '--log-level',
        'error',
      ],
      {
        cwd: dir,
        repoRoot: dir,
        timeoutMs: TIMEOUT_MS,
        skipAllowlist: true,
        input: text,
        env: { PATH: env.PATH ?? '/usr/bin:/bin', HOME: dir },
      }
    );

    const missing = res.exitCode === null && /\bENOENT\b/.test(res.stderr) && !res.timedOut;
    if (missing) {
      if (mode === 'required') {
        throw new GitleaksError(
          `gitleaks er påkrevd (AGENT_GITLEAKS=required), men ${gitleaksBin(env)} finnes ikke.`
        );
      }
      return { status: 'skipped', ruleIds: [], detail: 'gitleaks ikke installert' };
    }
    if (res.timedOut || (res.exitCode !== 0 && res.exitCode !== LEAKS_EXIT_CODE)) {
      throw new GitleaksError(
        `gitleaks feilet (exit ${res.exitCode ?? 'n/a'}${res.timedOut ? ', tidsavbrudd' : ''}): ${res.stderr.trim().slice(0, 300)}`
      );
    }
    let findings: unknown;
    try {
      findings = JSON.parse(res.stdout.trim() === '' ? '[]' : res.stdout);
    } catch {
      throw new GitleaksError('gitleaks-rapporten kunne ikke tolkes som JSON.');
    }
    if (!Array.isArray(findings)) {
      throw new GitleaksError('gitleaks-rapporten er ikke en liste.');
    }
    const ruleIds = [
      ...new Set(
        findings.map((f) => {
          const id = (f as { RuleID?: unknown }).RuleID;
          return typeof id === 'string' && id !== '' ? id : 'ukjent-regel';
        })
      ),
    ].sort();
    if (ruleIds.length === 0 && res.exitCode === LEAKS_EXIT_CODE) {
      throw new GitleaksError('gitleaks meldte funn, men rapporten er tom.');
    }
    return ruleIds.length > 0
      ? { status: 'findings', ruleIds, detail: `${findings.length} funn` }
      : { status: 'clean', ruleIds: [], detail: 'ingen funn' };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface GitleaksStatus {
  mode: GitleaksMode | 'ugyldig';
  bin: string;
  available: boolean;
  version: string | null;
  detail: string;
}

/** For `doctor`: modus, og om binæren finnes og svarer på `gitleaks version`. */
export async function inspectGitleaks(
  env: NodeJS.ProcessEnv = process.env
): Promise<GitleaksStatus> {
  const bin = gitleaksBin(env);
  let mode: GitleaksMode;
  try {
    mode = gitleaksMode(env);
  } catch (err) {
    return {
      mode: 'ugyldig',
      bin,
      available: false,
      version: null,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
  const dir = mkdtempSync(resolve(tmpdir(), 'nokto-gitleaks-'));
  try {
    const res = await runCommand([bin, 'version'], {
      cwd: dir,
      repoRoot: dir,
      timeoutMs: 15_000,
      skipAllowlist: true,
      env: { PATH: env.PATH ?? '/usr/bin:/bin', HOME: dir },
    });
    const version = res.ok ? (res.stdout.trim().split('\n')[0] ?? null) : null;
    const available = res.ok;
    const detail = available
      ? mode === 'off'
        ? 'gitleaks finnes, men laget er slått av (AGENT_GITLEAKS=off).'
        : 'gitleaks skanner agentgrenen før gjennomgang og før push.'
      : mode === 'required'
        ? `gitleaks er påkrevd, men ${bin} kan ikke kjøres: oppgaver stopper ved hemmelighetsskanningen.`
        : mode === 'auto'
          ? `${bin} ikke funnet: bare orkestratorens egne mønstre brukes.`
          : 'gitleaks er slått av (AGENT_GITLEAKS=off).';
    return { mode, bin, available, version, detail };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
