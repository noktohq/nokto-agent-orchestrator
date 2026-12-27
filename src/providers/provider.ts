import type { z } from 'zod';
import type { Runner } from '../sandbox/runner.js';

/**
 * Felles grensesnitt for modelleverandørene (P1-1). Orkestratoren kjenner bare dette:
 * hvilken leverandør som brukes til hva, avgjøres av oppgavekontrakten og av
 * tilgjengelighet, ikke av `if`-grener i pipelinen.
 *
 * - Prompten sendes på stdin (CLI-ene) eller i API-kallet (Gemini), aldri i argv. En
 *   prompt på flere hundre kB fungerer derfor, og den synes ikke i prosesslisten.
 * - Strukturert output: `jsonSchema` sendes til leverandøren der den støtter det
 *   (`claude --json-schema`, `codex exec --output-schema`, Gemini `responseJsonSchema`).
 *   Svaret valideres uansett med zod av kalleren (se parseStructured).
 * - Kostnad, tokenbruk og modell rapporteres per kall når leverandøren oppgir dem.
 */
export type ModelProviderName = 'claude' | 'codex' | 'gemini';

/**
 * Rollen styrer tilgang: bare `implement` kan endre filer. De andre rollene kjører i
 * plan-/lesemodus, og i sandboxen er katalogen montert skrivebeskyttet.
 */
export type ProviderRole = 'plan' | 'validate' | 'implement' | 'review' | 'secondary_review';

export function roleWrites(role: ProviderRole): boolean {
  return role === 'implement';
}

export interface ProviderRequest {
  role: ProviderRole;
  prompt: string;
  /** Katalogen agenten jobber i: worktreet, eller repo-roten ved planlegging og validering. */
  cwd: string;
  /** JSON Schema for svaret. Utelatt for implementering. */
  jsonSchema?: Record<string, unknown>;
  timeoutMs: number;
  /** Høyeste kostnad for dette kallet i USD. Bare leverandører som kan håndheve den, bruker den. */
  maxBudgetUsd?: number;
  signal?: AbortSignal;
  /**
   * Hvor CLI-en kjører: Docker-sandboxen, eller verten med `--unsafe-host`. Utelatt: på
   * verten med allowlist-miljø (bare for kommandoer uten oppgave, som `doctor`).
   */
  runner?: Runner;
}

export interface ProviderResponse {
  provider: ModelProviderName;
  /** Kallet fullførte uten feil. Sier ingenting om innholdet. */
  ok: boolean;
  /**
   * Leverandøren kunne ikke startes (binær finnes ikke, nøkkel mangler). Kalleren kan da
   * prøve neste leverandør i kontraktens liste.
   */
  unavailable: boolean;
  /** Sluttsvaret som tekst. */
  text: string;
  /** Strukturert svar fra leverandøren (Claude `structured_output`), ellers undefined. */
  structured: unknown;
  /** USD for kallet: oppgitt av leverandøren, eller beregnet (`costEstimated`). null: ukjent. */
  costUsd: number | null;
  /** `costUsd` er tokens ganger operatørens pris (pricing.ts), ikke oppgitt av leverandøren. */
  costEstimated: boolean;
  /** Alle input-tokens, også de som er lest fra cache. */
  inputTokens: number | null;
  /** Den delen av `inputTokens` som er lest fra cache, når leverandøren oppgir den. */
  cachedInputTokens: number | null;
  outputTokens: number | null;
  /** Modellen som faktisk svarte, når leverandøren oppgir den. */
  model: string | null;
  durationMs: number;
  timedOut: boolean;
  aborted: boolean;
  /** Feilmelding eller stderr-hale. Aldri nøkler. */
  errorTail: string;
}

export interface ModelProvider {
  readonly name: ModelProviderName;
  /** Kan få skrivetilgang til et worktree (implementere). Gemini kan ikke. */
  readonly canWrite: boolean;
  run(req: ProviderRequest): Promise<ProviderResponse>;
}

/** Ingen av de tillatte leverandørene kan brukes (ikke installert, nøkkel mangler). */
export class ProviderUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderUnavailableError';
  }
}

/** Et kall til en leverandør feilet: exit-kode, tidsavbrudd, feil fra API-et. */
export class ProviderCallError extends Error {
  constructor(
    message: string,
    readonly response: ProviderResponse | null = null
  ) {
    super(message);
    this.name = 'ProviderCallError';
  }
}

/** Svaret fulgte ikke skjemaet. Regnes som leverandørfeil, aldri som godkjenning. */
export class StructuredOutputError extends ProviderCallError {
  constructor(message: string, response: ProviderResponse | null = null) {
    super(message, response);
    this.name = 'StructuredOutputError';
  }
}

/** Tom respons med gitte felt. Brukes av adapterne for feil før eller uten kall. */
export function emptyResponse(
  provider: ModelProviderName,
  fields: Partial<ProviderResponse> = {}
): ProviderResponse {
  return {
    provider,
    ok: false,
    unavailable: false,
    text: '',
    structured: undefined,
    costUsd: null,
    costEstimated: false,
    inputTokens: null,
    cachedInputTokens: null,
    outputTokens: null,
    model: null,
    durationMs: 0,
    timedOut: false,
    aborted: false,
    errorTail: '',
    ...fields,
  };
}

/** Exit-koden eller feilen betyr at binæren ikke finnes (127, ENOENT, Dockers "executable file not found"). */
export function looksUnavailable(exitCode: number | null, stderr: string): boolean {
  if (exitCode === 127) return true;
  return /\bENOENT\b|executable file not found|command not found/i.test(stderr);
}

/** Største antall JSON-kandidater vi prøver fra en tekst. */
const MAX_CANDIDATES = 20;

/**
 * Finner JSON-objekter i en tekst uten grådig regex: hele teksten, innholdet i
 * kodeblokker, og hvert balanserte `{…}` på toppnivå (strenger og escape-tegn håndteres).
 * Rekkefølgen er den kandidatene prøves i.
 */
export function jsonCandidates(text: string): string[] {
  const trimmed = text.trim();
  const out: string[] = [];
  const push = (c: string): void => {
    const t = c.trim();
    if (t !== '' && !out.includes(t) && out.length < MAX_CANDIDATES) out.push(t);
  };
  push(trimmed);
  for (const m of trimmed.matchAll(/```(?:json)?[ \t]*\n?([\s\S]*?)```/g)) {
    if (m[1] !== undefined) push(m[1]);
  }
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < trimmed.length && out.length < MAX_CANDIDATES; i++) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"' && depth > 0) {
      inString = true;
    } else if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        push(trimmed.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return out;
}

/**
 * Validerer et strukturert svar mot `schema`. Leverandørens eget strukturerte felt
 * (Claude `structured_output`) brukes når det finnes og er gyldig. Ellers prøves
 * JSON-kandidater i teksten.
 *
 * Fail closed:
 * - Ingen kandidat passer: StructuredOutputError med de første avvikene. Typer valideres
 *   strengt, så en plan med `steps: [42]` avvises (F12).
 * - Teksten har flere gyldige svar som er ulike: StructuredOutputError. Et tvetydig svar
 *   («{"approved": false} … {"approved": true}») tolkes aldri.
 */
export function parseStructured<T>(
  schema: z.ZodType<T>,
  response: Pick<ProviderResponse, 'structured' | 'text'> & Partial<ProviderResponse>
): T {
  const provider = response.provider !== undefined ? ` fra ${response.provider}` : '';
  const full = 'provider' in response ? (response as ProviderResponse) : null;
  let firstIssues: string | null = null;
  const issues = (error: z.ZodError): string =>
    error.issues
      .slice(0, 3)
      .map((i) => `${i.path.join('.') || '(rot)'}: ${i.message}`)
      .join('; ');

  if (response.structured !== undefined && response.structured !== null) {
    const result = schema.safeParse(response.structured);
    if (result.success) return result.data;
    firstIssues = issues(result.error);
  }

  const valid = new Map<string, T>();
  for (const text of jsonCandidates(response.text)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      continue;
    }
    const result = schema.safeParse(parsed);
    if (result.success) valid.set(JSON.stringify(result.data), result.data);
    else firstIssues ??= issues(result.error);
  }
  if (valid.size === 1) return [...valid.values()][0] as T;
  if (valid.size > 1) {
    throw new StructuredOutputError(
      `Svaret${provider} inneholder ${valid.size} ulike svar. Et tvetydig svar brukes ikke.`,
      full
    );
  }
  throw new StructuredOutputError(
    firstIssues !== null
      ? `Svaret${provider} har feil form (${firstIssues}).`
      : `Fant ingen gyldig JSON i svaret${provider}.`,
    full
  );
}
