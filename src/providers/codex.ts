import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { runCommand, tail } from './exec.js';
import { agentEnv } from '../sandbox/env.js';
import { priceTokens } from './pricing.js';
import {
  emptyResponse,
  looksUnavailable,
  roleWrites,
  type ModelProvider,
  type ProviderRequest,
  type ProviderResponse,
} from './provider.js';
import type { OrchestratorConfig } from '../config.js';

/**
 * Codex-adapter. Bruker den installerte `codex` CLI-en:
 *
 *   codex -a never exec -C <cwd> -s <read-only|workspace-write> --json -o <fil>
 *         [--output-schema <fil>] [-m <modell>] -                < prompt på stdin
 *
 * Argumentrekkefølgen er kontrakttestet mot codex-cli (se cliVersions.ts og
 * tests/contract/cli-contract.test.ts). `-a/--ask-for-approval` er en global flagg og MÅ
 * stå før `exec`: etter `exec` avviser CLI-en hele kallet med exit 2. Prompt-argumentet
 * `-` betyr at prompten leses fra stdin, så den aldri står i argv.
 *
 * `-a never`: orkestratoren kjører uten menneske til stede, og andre modi kan vente på et
 * godkjenningsprompt som aldri besvares. `--dangerously-bypass-approvals-and-sandbox`,
 * `--yolo` og `-s danger-full-access` brukes ALDRI (se også config.ts).
 *
 * Bare implementering får `workspace-write`. Alle andre roller kjører `read-only`.
 *
 * `--json` gir JSONL på stdout. `turn.completed` har `usage` (input_tokens,
 * cached_input_tokens, output_tokens), der input_tokens inkluderer de cachede. Codex oppgir
 * ikke kostnad: `costUsd` beregnes med AGENT_CODEX_PRICE_USD_PER_MTOK, og er null uten den.
 */
export type CodexSandbox = 'read-only' | 'workspace-write';

/** Bygger argv for `codex exec`. Eksportert for kontrakttesten mot ekte CLI. */
export function buildCodexArgv(
  config: Pick<OrchestratorConfig, 'codexBin' | 'codexModel'>,
  opts: { cwd: string; sandbox: CodexSandbox; outputFile: string; schemaFile?: string }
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
  if (opts.schemaFile !== undefined) argv.push('--output-schema', opts.schemaFile);
  if (config.codexModel) argv.push('-m', config.codexModel);
  argv.push('-');
  return argv;
}

export interface CodexUsage {
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  errors: string[];
}

/** Summerer `usage` fra alle `turn.completed` i JSONL-strømmen og samler feilmeldinger. */
export function parseCodexEvents(stdout: string): CodexUsage {
  let input: number | null = null;
  let cached: number | null = null;
  let output: number | null = null;
  const errors: string[] = [];
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (event.type === 'turn.completed') {
      const usage = (event.usage ?? {}) as Record<string, unknown>;
      const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
      input = (input ?? 0) + num(usage.input_tokens);
      cached = (cached ?? 0) + num(usage.cached_input_tokens);
      output = (output ?? 0) + num(usage.output_tokens);
    } else if (event.type === 'turn.failed' || event.type === 'error') {
      const err = event.error as Record<string, unknown> | undefined;
      const msg = typeof err?.message === 'string' ? err.message : event.message;
      if (typeof msg === 'string') errors.push(msg);
    }
  }
  return { inputTokens: input, cachedInputTokens: cached, outputTokens: output, errors };
}

export class CodexProvider implements ModelProvider {
  readonly name = 'codex' as const;
  readonly canWrite = true;

  constructor(private readonly config: OrchestratorConfig) {}

  async run(req: ProviderRequest): Promise<ProviderResponse> {
    const sandbox: CodexSandbox = roleWrites(req.role) ? 'workspace-write' : 'read-only';
    // loadConfig() avviser danger-full-access; dette er et ekstra lag.
    if (roleWrites(req.role) && this.config.codexSandbox !== 'workspace-write') {
      throw new Error(
        `Codex-sandbox "${this.config.codexSandbox}" er ikke tillatt for implementering.`
      );
    }
    const tmpDir = mkdtempSync(resolve(tmpdir(), 'nokto-agent-codex-'));
    const outputFile = resolve(tmpDir, 'final-message.txt');
    try {
      let schemaFile: string | undefined;
      if (req.jsonSchema !== undefined) {
        schemaFile = resolve(tmpDir, 'output-schema.json');
        writeFileSync(schemaFile, JSON.stringify(req.jsonSchema));
      }
      const argv = buildCodexArgv(this.config, {
        cwd: req.cwd,
        sandbox,
        outputFile,
        ...(schemaFile !== undefined ? { schemaFile } : {}),
      });

      const res = req.runner
        ? await req.runner.exec({
            purpose: 'agent',
            argv: [req.runner.agentBin('codex', this.config.codexBin), ...argv.slice(1)],
            cwd: req.cwd,
            readOnly: !roleWrites(req.role),
            timeoutMs: req.timeoutMs,
            // Resultatfilen skrives av Codex i containeren og leses her etterpå.
            writableDirs: [tmpDir],
            input: req.prompt,
            ...(req.signal !== undefined ? { signal: req.signal } : {}),
          })
        : await runCommand(argv, {
            cwd: req.cwd,
            repoRoot: req.cwd,
            timeoutMs: req.timeoutMs,
            skipAllowlist: true,
            env: agentEnv(),
            input: req.prompt,
            ...(req.signal !== undefined ? { signal: req.signal } : {}),
          });

      let finalMessage = '';
      try {
        finalMessage = readFileSync(outputFile, 'utf8').trim();
      } catch {
        finalMessage = '';
      }
      const events = parseCodexEvents(res.stdout);
      const aborted = res.aborted === true;
      const costUsd = priceTokens(this.config.codexPrice, events);

      return emptyResponse('codex', {
        ok: res.ok,
        unavailable: !aborted && !res.timedOut && looksUnavailable(res.exitCode, res.stderr),
        text: finalMessage,
        costUsd,
        costEstimated: costUsd !== null,
        inputTokens: events.inputTokens,
        cachedInputTokens: events.cachedInputTokens,
        outputTokens: events.outputTokens,
        model: this.config.codexModel ?? null,
        durationMs: res.durationMs,
        timedOut: res.timedOut,
        aborted,
        errorTail: tail([...events.errors, res.stderr].filter((s) => s.trim() !== '').join('\n')),
      });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}
