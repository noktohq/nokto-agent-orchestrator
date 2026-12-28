import { ClaudeProvider } from './claude.js';
import { CodexProvider } from './codex.js';
import { GeminiProvider } from './gemini.js';
import { runDoctor } from './detect.js';
import type { ModelProvider, ModelProviderName } from './provider.js';
import type { Runner } from '../sandbox/runner.js';
import type { OrchestratorConfig } from '../config.js';

/** Adapteren for en leverandør. Orkestratoren kaller bare dette, aldri adapterne direkte. */
export function getProvider(name: ModelProviderName, config: OrchestratorConfig): ModelProvider {
  switch (name) {
    case 'claude':
      return new ClaudeProvider(config);
    case 'codex':
      return new CodexProvider(config);
    case 'gemini':
      return new GeminiProvider(config);
  }
}

/**
 * Leverandørene som kan brukes. CLI-ene sjekkes der de faktisk kjører (i sandbox-imaget,
 * eller på verten med `--unsafe-host`), og i sandboxen må nøkkelen være satt. Gemini er tilgjengelig når nøkkelen er satt; om den
 * er gyldig, vises først ved et kall.
 */
export async function availableProviders(
  config: OrchestratorConfig,
  runner?: Runner
): Promise<Set<ModelProviderName>> {
  const out = new Set<ModelProviderName>();
  if (runner) {
    for (const cli of await runner.availableAgents()) {
      if ((runner.credentialBlocker?.(cli) ?? null) === null) out.add(cli);
    }
  } else {
    for (const r of await runDoctor(config)) {
      if (r.available && (r.provider === 'claude' || r.provider === 'codex')) out.add(r.provider);
    }
  }
  if (config.geminiApiKey) out.add('gemini');
  return out;
}

/** Første leverandør i `allowed` som er tilgjengelig, ellers null. */
export function pickProvider<T extends string>(
  allowed: readonly T[],
  available: ReadonlySet<string>
): T | null {
  return allowed.find((p) => available.has(p)) ?? null;
}
