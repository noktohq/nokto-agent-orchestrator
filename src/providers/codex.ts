import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { runCommand, tail } from './exec.js';
import { agentEnv } from '../security/gitIntegrity.js';
import type { OrchestratorConfig } from '../config.js';

/**
 * Codex-provider — spawner den ekte `codex` CLI-en når den er installert.
 *
 *   codex -a never exec -C <worktree> -s <read-only|workspace-write>
 *         --json -o <output-file> [-m <model>] -- "<prompt>"
 *
 * Argumentrekkefølgen er kontrakttestet mot codex-cli (se cliVersions.ts og
 * tests/contract/cli-contract.test.ts). `-a/--ask-for-approval` er en global flagg og
 * MÅ stå før `exec`: etter `exec` avviser CLI-en hele kallet med exit 2 ("unexpected
 * argument '-a' found"). Prompten står sist, etter `--`, så tekst som starter med `-`
 * aldri tolkes som en flagg.
 *
 * `-a never` er valgt eksplisitt fremfor "untrusted"/"on-request": orkestratoren
 * kjører uten menneske til stede, og disse modiene kan eskalere til et
 * godkjenningsprompt som aldri besvares og bare venter til timeout. Med
 * "never" returneres kommandofeil direkte til modellen i stedet.
 * `--dangerously-bypass-approvals-and-sandbox`/`--yolo` og
 * `-s danger-full-access` brukes ALDRI av denne adapteren — eksplisitt
 * ekskludert som en sikkerhetsgrense (se også config.ts: sandboxEnv()).
 */
export interface RunCodexOptions {
  cwd: string;
  repoRoot: string;
  /** Overstyrer config.codexSandbox — bruk "read-only" for review-/analyseoppgaver. */
  sandboxOverride?: 'read-only' | 'workspace-write';
}

export interface CodexOutcome {
  ok: boolean;
  finalMessage: string;
  stdoutTail: string;
  stderrTail: string;
  timedOut: boolean;
  exitCode: number | null;
}

/** Bygger argv for `codex exec`. Eksportert for kontrakttesten mot ekte CLI. */
export function buildCodexArgv(
  prompt: string,
  config: Pick<OrchestratorConfig, 'codexBin' | 'codexModel'>,
  opts: { cwd: string; sandbox: 'read-only' | 'workspace-write'; outputFile: string }
): string[] {
  const argv: string[] = [
    config.codexBin,
    '-a',
    'never',
    'exec',
    '-C',
    opts.cwd,
    '-s',
    opts.sandbox,
    '--json',
    '-o',
    opts.outputFile,
  ];
  if (config.codexModel) argv.push('-m', config.codexModel);
  argv.push('--', prompt);
  return argv;
}

export async function runCodex(
  prompt: string,
  config: OrchestratorConfig,
  opts: RunCodexOptions
): Promise<CodexOutcome> {
  const tmpDir = mkdtempSync(resolve(tmpdir(), 'nokto-agent-codex-'));
  const outputFile = resolve(tmpDir, 'final-message.txt');

  try {
    const sandbox = opts.sandboxOverride ?? config.codexSandbox;
    // loadConfig() avviser danger-full-access; dette er et ekstra lag for kode som bygger config selv.
    if (sandbox !== 'read-only' && sandbox !== 'workspace-write') {
      throw new Error(`Codex-sandbox "${sandbox}" er ikke tillatt av orkestratoren.`);
    }
    const argv = buildCodexArgv(prompt, config, { cwd: opts.cwd, sandbox, outputFile });

    const res = await runCommand(argv, {
      cwd: opts.cwd,
      repoRoot: opts.repoRoot,
      timeoutMs: config.codexTimeoutSec * 1000,
      skipAllowlist: true,
      // Agenten skal ikke arve GITHUB_TOKEN o.l.: da kunne den pushe selv, utenom push-vakten.
      env: agentEnv(),
    });

    let finalMessage = '';
    try {
      finalMessage = readFileSync(outputFile, 'utf8').trim();
    } catch {
      finalMessage = '';
    }

    return {
      ok: res.ok && !res.timedOut,
      finalMessage,
      stdoutTail: tail(res.stdout),
      stderrTail: tail(res.stderr),
      timedOut: res.timedOut,
      exitCode: res.exitCode,
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}
