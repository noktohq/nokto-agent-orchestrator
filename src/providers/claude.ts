import { runCommand, tail } from './exec.js';
import { agentEnv } from '../sandbox/env.js';
import {
  IMPLEMENTER_DISALLOWED_TOOLS,
  implementerAllowedTools,
  READ_ONLY_ALLOWED_TOOLS,
  READ_ONLY_DISALLOWED_TOOLS,
} from './claudeTools.js';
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
 * Claude-adapter. Bruker den installerte `claude` CLI-en. Flaggene er kontrakttestet mot
 * versjonen i cliVersions.ts (tests/contract/cli-contract.test.ts):
 *
 *   claude -p --output-format json --permission-mode <mode>
 *          [--model <navn>] [--max-budget-usd <n>] [--json-schema <skjema>]
 *          [--allowedTools …] [--disallowedTools …]          < prompt på stdin
 *
 * `-p` uten prompt-argument leser prompten fra stdin. Prompten havner dermed aldri i argv:
 * ingen grense på 128 KiB per argument, og den synes ikke i prosesslisten.
 *
 * Resultat-JSON (`--output-format json`) har blant annet `is_error`, `result`,
 * `structured_output` (med `--json-schema`), `total_cost_usd`, `usage` og `modelUsage`
 * (nøkkel per modell). Ingen modellnavn er hardkodet: `--model` utelates med mindre
 * AGENT_CLAUDE_MODEL er satt.
 */
export interface ClaudeResultJson {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  structured_output?: unknown;
  total_cost_usd?: number;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
  modelUsage?: Record<string, { costUSD?: number } | undefined>;
  errors?: string[];
}

export type ClaudePermissionMode = 'plan' | 'acceptEdits';

export interface ClaudeArgvOptions {
  permissionMode: ClaudePermissionMode;
  maxBudgetUsd?: number;
  jsonSchema?: Record<string, unknown>;
  allowedTools?: readonly string[];
  disallowedTools?: readonly string[];
}

/**
 * Bygger argv for `claude -p`. Eksportert for kontrakttesten mot ekte CLI. Verktøylistene
 * er variadiske og står sist, så ingen flagg etter dem slukes.
 */
export function buildClaudeArgv(
  config: Pick<OrchestratorConfig, 'claudeBin' | 'claudeModel'>,
  opts: ClaudeArgvOptions
): string[] {
  const argv: string[] = [
    config.claudeBin,
    '-p',
    '--output-format',
    'json',
    '--permission-mode',
    opts.permissionMode,
  ];
  if (config.claudeModel) argv.push('--model', config.claudeModel);
  if (opts.maxBudgetUsd !== undefined) argv.push('--max-budget-usd', String(opts.maxBudgetUsd));
  if (opts.jsonSchema !== undefined) argv.push('--json-schema', JSON.stringify(opts.jsonSchema));
  if (opts.allowedTools && opts.allowedTools.length > 0) {
    argv.push('--allowedTools', ...opts.allowedTools);
  }
  if (opts.disallowedTools && opts.disallowedTools.length > 0) {
    argv.push('--disallowedTools', ...opts.disallowedTools);
  }
  return argv;
}

/** Argv-valg for en rolle: implementering får skrive med verktøylisten, de andre bare lese. */
export function claudeArgvOptions(
  req: Pick<ProviderRequest, 'role' | 'jsonSchema' | 'maxBudgetUsd' | 'runner'>,
  config: Pick<OrchestratorConfig, 'claudeMaxBudgetUsd'>
): ClaudeArgvOptions {
  const budget = req.maxBudgetUsd ?? config.claudeMaxBudgetUsd;
  const base = {
    ...(budget !== undefined ? { maxBudgetUsd: budget } : {}),
    ...(req.jsonSchema !== undefined ? { jsonSchema: req.jsonSchema } : {}),
  };
  if (roleWrites(req.role)) {
    return {
      ...base,
      permissionMode: 'acceptEdits',
      allowedTools: implementerAllowedTools(req.runner?.kind ?? 'host'),
      disallowedTools: IMPLEMENTER_DISALLOWED_TOOLS,
    };
  }
  return {
    ...base,
    permissionMode: 'plan',
    allowedTools: READ_ONLY_ALLOWED_TOOLS,
    disallowedTools: READ_ONLY_DISALLOWED_TOOLS,
  };
}

function finiteOrNull(n: unknown): number | null {
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

/** Modellen med høyest kostnad i `modelUsage`, ellers den første. */
function primaryModel(modelUsage: ClaudeResultJson['modelUsage']): string | null {
  if (!modelUsage) return null;
  let best: string | null = null;
  let bestCost = -1;
  for (const [name, usage] of Object.entries(modelUsage)) {
    const cost = finiteOrNull(usage?.costUSD) ?? 0;
    if (best === null || cost > bestCost) {
      best = name;
      bestCost = cost;
    }
  }
  return best;
}

/** Tolker stdout fra `claude -p --output-format json`. Null når det ikke er et JSON-objekt. */
export function parseClaudeResult(stdout: string): ClaudeResultJson | null {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as ClaudeResultJson)
      : null;
  } catch {
    return null;
  }
}

export class ClaudeProvider implements ModelProvider {
  readonly name = 'claude' as const;
  readonly canWrite = true;

  constructor(private readonly config: OrchestratorConfig) {}

  async run(req: ProviderRequest): Promise<ProviderResponse> {
    const argv = buildClaudeArgv(this.config, claudeArgvOptions(req, this.config));
    const res = req.runner
      ? await req.runner.exec({
          purpose: 'agent',
          argv: [req.runner.agentBin('claude', this.config.claudeBin), ...argv.slice(1)],
          cwd: req.cwd,
          readOnly: !roleWrites(req.role),
          timeoutMs: req.timeoutMs,
          input: req.prompt,
          ...(req.signal !== undefined ? { signal: req.signal } : {}),
        })
      : await runCommand(argv, {
          cwd: req.cwd,
          repoRoot: req.cwd,
          timeoutMs: req.timeoutMs,
          skipAllowlist: true,
          // Allowlist-miljø: ingen GITHUB_TOKEN, sky- eller databasenøkler (se sandbox/env.ts).
          env: agentEnv(),
          input: req.prompt,
          ...(req.signal !== undefined ? { signal: req.signal } : {}),
        });

    const parsed = parseClaudeResult(res.stdout);
    const usage = parsed?.usage;
    const inputTokens =
      usage === undefined
        ? null
        : (finiteOrNull(usage.input_tokens) ?? 0) +
          (finiteOrNull(usage.cache_creation_input_tokens) ?? 0) +
          (finiteOrNull(usage.cache_read_input_tokens) ?? 0);
    const errors = parsed?.errors?.filter((e) => typeof e === 'string').join('; ') ?? '';
    const aborted = res.aborted === true;

    return emptyResponse('claude', {
      // Exit 0 med JSON som ikke kan tolkes, er ikke suksess: resultatet kan ikke brukes.
      ok: res.ok && parsed !== null && parsed.is_error !== true,
      unavailable: !aborted && !res.timedOut && looksUnavailable(res.exitCode, res.stderr),
      text: typeof parsed?.result === 'string' ? parsed.result : '',
      structured: parsed?.structured_output,
      costUsd: finiteOrNull(parsed?.total_cost_usd),
      inputTokens,
      cachedInputTokens:
        usage === undefined ? null : (finiteOrNull(usage.cache_read_input_tokens) ?? 0),
      outputTokens: usage === undefined ? null : (finiteOrNull(usage.output_tokens) ?? 0),
      model: primaryModel(parsed?.modelUsage),
      durationMs: res.durationMs,
      timedOut: res.timedOut,
      aborted,
      errorTail: tail(
        [parsed?.is_error === true ? `${parsed.subtype ?? 'error'}: ${errors}` : '', res.stderr]
          .filter((s) => s.trim() !== '')
          .join('\n')
      ),
    });
  }
}
