/**
 * Pris for leverandører som oppgir tokens, men ikke kostnad (Codex, Gemini). Prisene er
 * operatørens (AGENT_CODEX_PRICE_USD_PER_MTOK, AGENT_GEMINI_PRICE_USD_PER_MTOK) og er aldri
 * hardkodet: de avhenger av modell og avtale, og de endres. Uten pris er kostnaden ukjent
 * (null), ikke 0.
 */
export interface TokenPrice {
  /** USD per million input-tokens. */
  input: number;
  /** USD per million output-tokens. */
  output: number;
  /** USD per million input-tokens lest fra cache. Utelatt i konfigurasjonen: som `input`. */
  cached: number;
}

export interface TokenCounts {
  /** Alle input-tokens, også de som er lest fra cache. */
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
}

export class TokenPriceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TokenPriceError';
  }
}

const KEYS = ['input', 'output', 'cached'] as const;
type PriceKey = (typeof KEYS)[number];

function isPriceKey(key: string): key is PriceKey {
  return (KEYS as readonly string[]).includes(key);
}

/** Tolker `input=<USD>,output=<USD>[,cached=<USD>]`, der tallene er USD per million tokens. */
export function parseTokenPrice(raw: string): TokenPrice {
  const values: Partial<Record<PriceKey, number>> = {};
  for (const part of raw.split(',')) {
    const [key = '', value = '', ...rest] = part.split('=').map((s) => s.trim());
    if (!isPriceKey(key) || rest.length > 0) {
      throw new TokenPriceError(`ukjent del "${part.trim()}"`);
    }
    if (values[key] !== undefined) throw new TokenPriceError(`${key} er oppgitt to ganger`);
    const n = Number(value);
    if (value === '' || !Number.isFinite(n) || n < 0) {
      throw new TokenPriceError(`${key} må være et tall som ikke er negativt`);
    }
    values[key] = n;
  }
  const { input, output, cached } = values;
  if (input === undefined || output === undefined) {
    throw new TokenPriceError('både input og output må oppgis');
  }
  return { input, output, cached: cached ?? input };
}

/** Beregnet kostnad i USD, eller null når prisen eller antall tokens er ukjent. */
export function priceTokens(price: TokenPrice | undefined, usage: TokenCounts): number | null {
  if (price === undefined || usage.inputTokens === null || usage.outputTokens === null) return null;
  const cached = Math.min(usage.cachedInputTokens ?? 0, usage.inputTokens);
  return (
    ((usage.inputTokens - cached) * price.input +
      cached * price.cached +
      usage.outputTokens * price.output) /
    1_000_000
  );
}
