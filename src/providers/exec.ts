import { spawn } from 'node:child_process';
import type { ProviderInvocationResult } from '../types.js';
import {
  assertCommandAllowed,
  type CommandContext,
  type PushPolicy,
} from '../security/allowlist.js';

export interface RunOptions {
  cwd: string;
  repoRoot: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  input?: string;
  readOnly?: boolean;
  /** Orkestratorens egne git-mutasjoner i repo-roten (worktree, branch -D, fetch). Se CommandContext. */
  internalMutation?: boolean;
  /** Push-regler (beskyttede grener, grenprefiks) for `git push`. Se PushPolicy. */
  pushPolicy?: PushPolicy;
  /** Skip allowlist-sjekk — brukes kun for provider-binærer (claude/codex) som ikke er git/pnpm/etc. */
  skipAllowlist?: boolean;
  /** Tid fra SIGTERM til SIGKILL ved timeout. Standard KILL_GRACE_MS. */
  killGraceMs?: number;
  /** Hvor lenge vi venter på at stdout/stderr lukkes etter at prosessen er borte. Standard CLOSE_GRACE_MS. */
  closeGraceMs?: number;
  /**
   * Avbryter kommandoen (kansellering, tidsfrist for oppgaven). Gruppen får SIGTERM og
   * SIGKILL som ved timeout, og resultatet får `aborted: true`.
   */
  signal?: AbortSignal;
}

/** Tid fra SIGTERM til SIGKILL når en kommando går over tiden. */
export const KILL_GRACE_MS = 5_000;

/**
 * Hvor lenge vi venter på at stdout/stderr lukkes etter at hovedprosessen er borte. En
 * prosess utenfor gruppen (som har kjørt setsid) kan holde rørene åpne; da lukker vi dem selv.
 */
export const CLOSE_GRACE_MS = 2_000;

const USE_PROCESS_GROUPS = process.platform !== 'win32';

/**
 * Prosessgrupper som kjører nå. Barn startes i egen gruppe (detached) så hele treet kan
 * drepes ved timeout. Det betyr også at de ikke får Ctrl-C fra terminalen: derfor dreper vi
 * gjenværende grupper når orkestratoren selv avsluttes eller får SIGINT/SIGTERM.
 */
const activeGroups = new Set<number>();
let cleanupInstalled = false;

function signalGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    if (USE_PROCESS_GROUPS) process.kill(-pid, signal);
    else process.kill(pid, signal);
  } catch {
    // ESRCH: gruppen finnes ikke lenger. Ingenting å drepe.
  }
}

function killAllGroups(): void {
  for (const pid of activeGroups) signalGroup(pid, 'SIGKILL');
  activeGroups.clear();
}

function installCleanup(): void {
  if (cleanupInstalled) return;
  cleanupInstalled = true;
  process.on('exit', killAllGroups);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.once(signal, () => {
      killAllGroups();
      // Ingen andre lyttere: gjenopprett standardoppførselen (avslutt) ved å sende signalet på nytt.
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
    });
  }
}

/**
 * Øvre grense for fanget stdout/stderr per kommando, i byte. Output over grensen kuttes,
 * og `stdoutTruncated`/`stderrTruncated` settes.
 */
export const MAX_CAPTURE_BYTES = 2_000_000;

/**
 * Samler en strøm som Buffer-biter og dekoder én gang til slutt, slik at et flerbyte-tegn
 * som deles over to biter ikke blir U+FFFD. Grensen telles i byte.
 */
class CaptureBuffer {
  private chunks: Buffer[] = [];
  private bytes = 0;
  truncated = false;

  push(chunk: Buffer): void {
    if (this.bytes >= MAX_CAPTURE_BYTES) {
      this.truncated = true;
      return;
    }
    const room = MAX_CAPTURE_BYTES - this.bytes;
    const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
    if (part.length < chunk.length) this.truncated = true;
    this.chunks.push(part);
    this.bytes += part.length;
  }

  text(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

/**
 * Trygg prosess-spawn. Kjører alltid som argv-array (aldri shell:true) og håndhever
 * allowlist for interne kommandoer.
 *
 * Prosesskontroll (POSIX):
 * - Barnet starter i egen prosessgruppe. Timeout sender SIGTERM til hele gruppen, og etter
 *   `killGraceMs` SIGKILL til hele gruppen, uansett om barnet tok imot SIGTERM. Barnebarn
 *   overlever ikke.
 * - Når hovedprosessen er ferdig, drepes resten av gruppen. Bakgrunnsprosesser en agent
 *   eller testkommando har startet, blir ikke liggende igjen.
 * - Løftet løses alltid: senest `closeGraceMs` etter at hovedprosessen er borte, også når en
 *   prosess utenfor gruppen holder stdout/stderr åpne.
 * - `signal` avbryter på samme måte som timeout. Et signal som allerede er avbrutt, starter
 *   ingen prosess.
 */
export async function runCommand(
  argv: readonly string[],
  opts: RunOptions
): Promise<ProviderInvocationResult> {
  if (!opts.skipAllowlist) {
    const ctx: CommandContext = {
      cwd: opts.cwd,
      repoRoot: opts.repoRoot,
      ...(opts.readOnly !== undefined ? { readOnly: opts.readOnly } : {}),
      ...(opts.internalMutation !== undefined ? { internalMutation: opts.internalMutation } : {}),
      ...(opts.pushPolicy !== undefined ? { pushPolicy: opts.pushPolicy } : {}),
    };
    assertCommandAllowed(argv, ctx);
  }

  const [bin, ...args] = argv;
  if (!bin) throw new Error('Tom kommando.');

  const start = Date.now();
  if (opts.signal?.aborted) {
    return {
      ok: false,
      exitCode: null,
      stdout: '',
      stderr: 'Avbrutt før start.',
      durationMs: 0,
      timedOut: false,
      aborted: true,
    };
  }

  const killGraceMs = opts.killGraceMs ?? KILL_GRACE_MS;
  const closeGraceMs = opts.closeGraceMs ?? CLOSE_GRACE_MS;

  return new Promise<ProviderInvocationResult>((resolvePromise) => {
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: USE_PROCESS_GROUPS,
    });
    const pid = child.pid;
    if (pid !== undefined) {
      installCleanup();
      activeGroups.add(pid);
    }

    const stdout = new CaptureBuffer();
    const stderr = new CaptureBuffer();
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let exited = false;
    let exitCode: number | null = null;
    let escalateTimer: NodeJS.Timeout | undefined;
    let closeTimer: NodeJS.Timeout | undefined;

    const finish = (code: number | null, extraStderr = ''): void => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      clearTimeout(escalateTimer);
      clearTimeout(closeTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (pid !== undefined) {
        // Gruppen ryddes ved 'exit'. Her bare dersom vi aldri så exit (f.eks. spawn-feil).
        if (!exited) signalGroup(pid, 'SIGKILL');
        activeGroups.delete(pid);
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolvePromise({
        ok: code === 0 && !timedOut && !aborted,
        exitCode: code,
        stdout: stdout.text(),
        stderr: extraStderr ? `${stderr.text()}\n${extraStderr}` : stderr.text(),
        durationMs: Date.now() - start,
        timedOut,
        ...(aborted ? { aborted: true } : {}),
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
      });
    };

    const terminate = (): void => {
      if (escalateTimer !== undefined || exited) return;
      signalGroup(pid, 'SIGTERM');
      escalateTimer = setTimeout(() => {
        if (exited) return; // 'exit' har allerede ryddet gruppen og satt sin egen frist.
        // Ikke betinget av child.killed: den er true så snart SIGTERM er SENDT.
        signalGroup(pid, 'SIGKILL');
        // Siste skanse: løs løftet selv om prosessen aldri rapporterer exit/close.
        closeTimer = setTimeout(() => finish(exitCode), closeGraceMs);
      }, killGraceMs);
    };

    const killTimer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, opts.timeoutMs);

    function onAbort(): void {
      aborted = true;
      terminate();
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));

    // EPIPE o.l. dersom barnet avslutter før input er skrevet. Ufarlig, men må ikke krasje.
    child.stdin?.on('error', () => undefined);
    if (opts.input !== undefined) {
      child.stdin?.write(opts.input);
    }
    child.stdin?.end();

    child.on('error', (err) => {
      finish(null, String(err));
    });

    child.on('exit', (code) => {
      exited = true;
      exitCode = code;
      // Rydd gruppen nå, så barnebarn som holder rørene åpne ikke blokkerer 'close'.
      signalGroup(pid, 'SIGKILL');
      if (pid !== undefined) activeGroups.delete(pid);
      clearTimeout(closeTimer);
      closeTimer = setTimeout(() => finish(code), closeGraceMs);
    });

    child.on('close', (code) => {
      finish(code ?? exitCode);
    });
  });
}

export function tail(text: string, maxChars = 4000): string {
  return text.length > maxChars ? text.slice(-maxChars) : text;
}
