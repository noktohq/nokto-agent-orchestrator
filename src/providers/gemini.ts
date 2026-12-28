import { GoogleGenAI } from '@google/genai';
import { tail } from './exec.js';
import { priceTokens } from './pricing.js';
import {
  emptyResponse,
  type ModelProvider,
  type ProviderRequest,
  type ProviderResponse,
} from './provider.js';
import type { OrchestratorConfig } from '../config.js';

/**
 * Gemini-adapter. Kaller Gemini-API-et direkte via den offisielle SDK-en (@google/genai):
 *
 *   ai.models.generateContent({ model, contents, config: { abortSignal,
 *     responseMimeType: 'application/json', responseJsonSchema } })
 *
 * Det finnes ingen CLI med verktøytilgang her: Gemini får bare prompt-teksten og kan aldri
 * lese eller endre filer. Leverandøren brukes derfor bare til leseroller, aldri som
 * implementerer (`canWrite` er false), og kallet går fra verten, ikke fra sandboxen.
 *
 * Nøkkelen leses fra GEMINI_API_KEY (config.ts), sendes bare til SDK-en og fjernes fra
 * feilmeldinger. API-et krever et eksplisitt modellnavn: GEMINI_MODEL.
 *
 * Bruk: `usageMetadata`. Input er `promptTokenCount`, som inkluderer `cachedContentTokenCount`.
 * Output er `candidatesTokenCount` pluss `thoughtsTokenCount`: API-et teller tankene for seg.
 * API-et oppgir ikke kostnad: `costUsd` beregnes med AGENT_GEMINI_PRICE_USD_PER_MTOK, og er
 * null uten den.
 */

/**
 * SDK 3 bruker v1 som standard. v1beta beholdes: `-latest`-aliasene og noen `-preview`-modeller
 * finnes bare der, og GEMINI_MODEL kan være en av dem.
 */
const GEMINI_API_VERSION = 'v1beta';

/** Fjerner API-nøkkelen fra en feilmelding før den returneres. */
function stripApiKey(text: string, apiKey: string): string {
  return text.split(apiKey).join('[GEMINI_API_KEY]');
}

function countOrNull(n: unknown): number | null {
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

/** Tankene telles bare når API-et oppgir tokens for svaret eller tankene. */
function outputTokenCount(candidates: unknown, thoughts: unknown): number | null {
  const c = countOrNull(candidates);
  const t = countOrNull(thoughts);
  return c === null && t === null ? null : (c ?? 0) + (t ?? 0);
}

export class GeminiProvider implements ModelProvider {
  readonly name = 'gemini' as const;
  readonly canWrite = false;

  constructor(private readonly config: OrchestratorConfig) {}

  async run(req: ProviderRequest): Promise<ProviderResponse> {
    const apiKey = this.config.geminiApiKey;
    if (!apiKey) {
      return emptyResponse('gemini', {
        unavailable: true,
        errorTail: 'GEMINI_API_KEY er ikke satt. Gemini er utilgjengelig.',
      });
    }
    if (req.role === 'implement') {
      throw new Error('Gemini kan ikke brukes som implementerer.');
    }

    const ai = new GoogleGenAI({ apiKey, apiVersion: GEMINI_API_VERSION });
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, req.timeoutMs);
    const onAbort = (): void => controller.abort();
    if (req.signal?.aborted) controller.abort();
    else req.signal?.addEventListener('abort', onAbort, { once: true });
    const start = Date.now();

    try {
      const response = await ai.models.generateContent({
        model: this.config.geminiModel,
        contents: req.prompt,
        config: {
          abortSignal: controller.signal,
          // Ett kall er én betalt forespørsel. SDK 3 sender ellers nye ved CONTINUATION, uten at
          // budsjettet kontrolleres mellom dem, og bruken går tapt hvis en av dem feiler.
          automaticContinuation: false,
          ...(req.jsonSchema !== undefined
            ? { responseMimeType: 'application/json', responseJsonSchema: req.jsonSchema }
            : {}),
        },
      });
      const text = response.text ?? '';
      const usage = response.usageMetadata;
      const tokens = {
        inputTokens: countOrNull(usage?.promptTokenCount),
        cachedInputTokens: countOrNull(usage?.cachedContentTokenCount),
        outputTokens: outputTokenCount(usage?.candidatesTokenCount, usage?.thoughtsTokenCount),
      };
      const costUsd = priceTokens(this.config.geminiPrice, tokens);
      return emptyResponse('gemini', {
        // En tom respons er ikke suksess.
        ok: text.trim() !== '',
        text,
        costUsd,
        costEstimated: costUsd !== null,
        ...tokens,
        model: response.modelVersion ?? this.config.geminiModel,
        durationMs: Date.now() - start,
        errorTail: text.trim() === '' ? 'Gemini returnerte tom respons.' : '',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return emptyResponse('gemini', {
        durationMs: Date.now() - start,
        timedOut,
        aborted: !timedOut && req.signal?.aborted === true,
        errorTail: tail(stripApiKey(msg, apiKey)),
      });
    } finally {
      clearTimeout(timer);
      req.signal?.removeEventListener('abort', onAbort);
    }
  }
}
