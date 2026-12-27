import { randomBytes } from 'node:crypto';
import type { AuditEvent, AuditSink } from '../audit.js';

/**
 * OpenTelemetry-eksport av auditloggen (P1-4, S15): OTLP/HTTP med JSON-koding, uten SDK.
 *
 * - Hver hendelse blir en loggpost (`/v1/logs`) med hele hendelsen som body og `seq`, `hash`
 *   og `prevHash` som attributter, så kjeden kan kontrolleres mot en kopi utenfor maskinen.
 * - Hver kjøring blir én trace: en rotspan for oppgaven og en span per `provider_call`
 *   (`/v1/traces`). Loggpostene peker på rotspanen.
 * - Forbigående feil (nettfeil, 429, 502, 503, 504) prøves på nytt med økende ventetid og
 *   `Retry-After`. Alle forsøk for en batch deler `OTEL_EXPORTER_OTLP_TIMEOUT`: så lenge kan
 *   en mottaker som er nede, høyst holde igjen batchen. Et nytt forsøk kan gi duplikater hos
 *   mottakeren; `nokto.audit.seq` og `nokto.audit.hash` skiller dem ut.
 * - Feil ved sending stopper aldri oppgaven. Antallet som ikke kom fram, skrives som
 *   `telemetry_export_failed` i auditfilen.
 *
 * Konfigureres med standardvariablene `OTEL_EXPORTER_OTLP_ENDPOINT` (eller
 * `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` / `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`),
 * `OTEL_EXPORTER_OTLP_HEADERS` og `OTEL_SERVICE_NAME`. Bare `http/json` støttes.
 */

export interface OtlpSettings {
  logsUrl: string | null;
  tracesUrl: string | null;
  /** Fra OTEL_EXPORTER_OTLP_HEADERS. Verdiene logges aldri. */
  headers: Record<string, string>;
  serviceName: string;
  /** Tid per batch, med nye forsøk. */
  timeoutMs: number;
}

export class OtlpConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OtlpConfigError';
  }
}

const SCOPE = { name: 'nokto-agent-orchestrator.audit', version: '1' };
const BATCH_DELAY_MS = 1000;
const MAX_BATCH = 200;

/** Statusene OTLP/HTTP-spesifikasjonen sier kan prøves på nytt. */
const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
const MAX_RETRIES = 5;
const RETRY_BASE_MS = 500;

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const v = env[name]?.trim();
  return v === undefined || v === '' ? undefined : v;
}

function parseEndpoint(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new OtlpConfigError(`Ugyldig OTLP-endepunkt: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new OtlpConfigError(`OTLP-endepunktet må være http(s): ${raw}`);
  }
  if (url.username !== '' || url.password !== '') {
    throw new OtlpConfigError(
      'OTLP-endepunktet kan ikke ha brukernavn eller passord i URL-en. Bruk OTEL_EXPORTER_OTLP_HEADERS.'
    );
  }
  return url;
}

/**
 * Et signalspesifikt endepunkt brukes som det er. Ellers legges `/v1/logs` eller `/v1/traces`
 * til stien i basisendepunktet (en eventuell spørrestreng beholdes).
 */
function signalUrl(
  base: string | undefined,
  specific: string | undefined,
  path: string
): string | null {
  if (specific !== undefined) return parseEndpoint(specific).toString();
  if (base === undefined) return null;
  const url = parseEndpoint(base);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}${path}`;
  return url.toString();
}

/** `k1=v1,k2=v2` med URL-kodede verdier (OTel-spesifikasjonen). */
export function parseOtlpHeaders(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (raw === undefined) return out;
  for (const part of raw.split(',')) {
    if (part.trim() === '') continue;
    const eq = part.indexOf('=');
    if (eq <= 0)
      throw new OtlpConfigError('OTEL_EXPORTER_OTLP_HEADERS må ha formen nøkkel=verdi,…');
    const key = part.slice(0, eq).trim();
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(key)) {
      throw new OtlpConfigError(`Ugyldig headernavn i OTEL_EXPORTER_OTLP_HEADERS: ${key}`);
    }
    let value: string;
    try {
      value = decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      throw new OtlpConfigError(`Ugyldig URL-koding i OTEL_EXPORTER_OTLP_HEADERS for ${key}`);
    }
    out[key] = value;
  }
  return out;
}

/** null når ingen OTLP-endepunkter er satt. Kaster OtlpConfigError ved ugyldig oppsett. */
export function loadOtlpSettings(env: NodeJS.ProcessEnv = process.env): OtlpSettings | null {
  const base = envValue(env, 'OTEL_EXPORTER_OTLP_ENDPOINT');
  const logsUrl = signalUrl(base, envValue(env, 'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT'), '/v1/logs');
  const tracesUrl = signalUrl(
    base,
    envValue(env, 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'),
    '/v1/traces'
  );
  if (logsUrl === null && tracesUrl === null) return null;
  const protocol = envValue(env, 'OTEL_EXPORTER_OTLP_PROTOCOL');
  if (protocol !== undefined && protocol !== 'http/json') {
    throw new OtlpConfigError(
      `OTEL_EXPORTER_OTLP_PROTOCOL=${protocol} støttes ikke. Orkestratoren sender bare http/json.`
    );
  }
  const timeoutRaw = envValue(env, 'OTEL_EXPORTER_OTLP_TIMEOUT');
  const timeoutMs = timeoutRaw === undefined ? 10_000 : Number(timeoutRaw);
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new OtlpConfigError('OTEL_EXPORTER_OTLP_TIMEOUT må være et positivt heltall (ms).');
  }
  return {
    logsUrl,
    tracesUrl,
    headers: parseOtlpHeaders(envValue(env, 'OTEL_EXPORTER_OTLP_HEADERS')),
    serviceName: envValue(env, 'OTEL_SERVICE_NAME') ?? 'nokto-agent-orchestrator',
    timeoutMs,
  };
}

type AnyValue =
  { stringValue: string } | { boolValue: boolean } | { intValue: string } | { doubleValue: number };
interface KeyValue {
  key: string;
  value: AnyValue;
}

function attr(key: string, value: unknown): KeyValue | null {
  if (typeof value === 'string') return { key, value: { stringValue: value } };
  if (typeof value === 'boolean') return { key, value: { boolValue: value } };
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Number.isInteger(value)
      ? { key, value: { intValue: String(value) } }
      : { key, value: { doubleValue: value } };
  }
  return null;
}

function attrs(entries: [string, unknown][]): KeyValue[] {
  return entries.map(([k, v]) => attr(k, v)).filter((a): a is KeyValue => a !== null);
}

function unixNano(ms: number): string {
  return `${BigInt(Math.round(ms)) * 1_000_000n}`;
}

const WARN_TYPES =
  /violation|secret_detected|failed|unavailable|missing|disabled|overridden|unrecoverable/;

interface SpanRecord {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: KeyValue[];
  status: { code: number; message?: string };
}

/** Mottakeren svarte med en feilstatus. */
class OtlpHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs: number | null
  ) {
    super(message);
    this.name = 'OtlpHttpError';
  }
}

/** `Retry-After` som sekunder eller HTTP-dato. null når den mangler eller ikke kan tolkes. */
export function parseRetryAfter(raw: string | null, nowMs: number = Date.now()): number | null {
  const value = raw?.trim() ?? '';
  if (value === '') return null;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, at - nowMs);
}

/** Ventetid før neste forsøk, eller null når feilen ikke skal prøves på nytt. */
function retryDelayMs(err: unknown, retry: number, baseMs: number): number | null {
  if (err instanceof OtlpHttpError && !RETRYABLE_STATUS.has(err.status)) return null;
  // Tilfeldig 50–100 %, så flere kjøringer ikke prøver i takt.
  const backoff = baseMs * 2 ** retry * (0.5 + Math.random() / 2);
  const retryAfter = err instanceof OtlpHttpError ? (err.retryAfterMs ?? 0) : 0;
  return Math.max(backoff, retryAfter);
}

async function post(
  url: string,
  body: string,
  headers: Record<string, string>,
  timeoutMs: number
): Promise<void> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new OtlpHttpError(
      `OTLP ${res.status} fra ${new URL(url).host}: ${text.slice(0, 200)}`,
      res.status,
      parseRetryAfter(res.headers.get('retry-after'))
    );
  }
}

/** Eksporterer én kjørings hendelser. Én instans per AuditLog. */
export class OtlpAuditSink implements AuditSink {
  readonly traceId = randomBytes(16).toString('hex');
  readonly rootSpanId = randomBytes(8).toString('hex');
  private readonly startedMs = Date.now();
  /** Rotspanen må dekke alle barn, også et kall som startet før sinken ble laget. */
  private earliestMs = this.startedMs;
  private logs: unknown[] = [];
  private spans: SpanRecord[] = [];
  private timer: NodeJS.Timeout | null = null;
  private inflight: Promise<void> = Promise.resolve();
  private sent = 0;
  private failed = 0;
  private lastError: string | null = null;
  private lastType: string | null = null;
  private closed = false;

  constructor(
    private readonly settings: OtlpSettings,
    private readonly taskId: string,
    private readonly opts: { retryBaseMs?: number } = {}
  ) {}

  emit(event: AuditEvent): void {
    if (this.closed) return;
    this.lastType = event.type;
    const tsMs = Date.parse(event.ts);
    if (this.settings.logsUrl !== null) {
      this.logs.push({
        timeUnixNano: unixNano(tsMs),
        observedTimeUnixNano: unixNano(Date.now()),
        severityNumber: WARN_TYPES.test(event.type) ? 13 : 9,
        severityText: WARN_TYPES.test(event.type) ? 'WARN' : 'INFO',
        body: { stringValue: JSON.stringify(event) },
        attributes: attrs([
          ['nokto.task_id', event.taskId],
          ['nokto.event.type', event.type],
          ['nokto.audit.seq', event.seq],
          ['nokto.audit.hash', event.hash],
          ['nokto.audit.prev_hash', event.prevHash],
        ]),
        traceId: this.traceId,
        spanId: this.rootSpanId,
      });
    }
    if (this.settings.tracesUrl !== null && event.type === 'provider_call') {
      const duration = typeof event.durationMs === 'number' ? event.durationMs : 0;
      this.earliestMs = Math.min(this.earliestMs, tsMs - duration);
      this.spans.push({
        traceId: this.traceId,
        spanId: randomBytes(8).toString('hex'),
        parentSpanId: this.rootSpanId,
        name: `provider_call ${String(event.role)}`,
        kind: 3, // CLIENT
        startTimeUnixNano: unixNano(tsMs - duration),
        endTimeUnixNano: unixNano(tsMs),
        attributes: attrs([
          ['nokto.task_id', event.taskId],
          ['nokto.provider', event.provider],
          ['nokto.role', event.role],
          ['nokto.model', event.model],
          ['nokto.cli_version', event.cliVersion],
          ['nokto.cost_usd', event.costUsd],
          ['nokto.cost_estimated', event.costEstimated],
          ['nokto.input_tokens', event.inputTokens],
          ['nokto.output_tokens', event.outputTokens],
          ['nokto.timed_out', event.timedOut],
          ['nokto.aborted', event.aborted],
          ['nokto.audit.seq', event.seq],
          ['nokto.audit.hash', event.hash],
        ]),
        status: event.ok === true ? { code: 1 } : { code: 2, message: 'kallet lyktes ikke' },
      });
    }
    if (this.logs.length + this.spans.length >= MAX_BATCH) {
      this.schedule(0);
    } else {
      this.schedule(BATCH_DELAY_MS);
    }
  }

  private schedule(delayMs: number): void {
    if (this.timer !== null && delayMs > 0) return;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.inflight = this.inflight.then(() => this.send());
    }, delayMs);
    this.timer.unref();
  }

  private resource(): { attributes: KeyValue[] } {
    return {
      attributes: attrs([
        ['service.name', this.settings.serviceName],
        ['nokto.task_id', this.taskId],
      ]),
    };
  }

  private async send(): Promise<void> {
    const logs = this.logs;
    const spans = this.spans;
    this.logs = [];
    this.spans = [];
    const { headers, timeoutMs } = this.settings;
    if (logs.length > 0 && this.settings.logsUrl !== null) {
      const body = JSON.stringify({
        resourceLogs: [
          { resource: this.resource(), scopeLogs: [{ scope: SCOPE, logRecords: logs }] },
        ],
      });
      await this.deliver(this.settings.logsUrl, body, headers, timeoutMs, logs.length);
    }
    if (spans.length > 0 && this.settings.tracesUrl !== null) {
      const body = JSON.stringify({
        resourceSpans: [{ resource: this.resource(), scopeSpans: [{ scope: SCOPE, spans }] }],
      });
      await this.deliver(this.settings.tracesUrl, body, headers, timeoutMs, spans.length);
    }
  }

  private async deliver(
    url: string,
    body: string,
    headers: Record<string, string>,
    timeoutMs: number,
    count: number
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (let retry = 0; ; retry++) {
      try {
        await post(url, body, headers, Math.max(1, deadline - Date.now()));
        this.sent += count;
        return;
      } catch (err) {
        const delay = retryDelayMs(err, retry, this.opts.retryBaseMs ?? RETRY_BASE_MS);
        if (delay === null || retry >= MAX_RETRIES || Date.now() + delay >= deadline) {
          this.failed += count;
          this.lastError = err instanceof Error ? err.message : String(err);
          return;
        }
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }

  async flush(final: boolean): Promise<{ sent: number; failed: number; lastError: string | null }> {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (final && !this.closed) {
      this.closed = true;
      if (this.settings.tracesUrl !== null) {
        const failedRun = this.lastType !== null && WARN_TYPES.test(this.lastType);
        this.spans.push({
          traceId: this.traceId,
          spanId: this.rootSpanId,
          name: `task ${this.taskId}`,
          kind: 1, // INTERNAL
          startTimeUnixNano: unixNano(this.earliestMs),
          endTimeUnixNano: unixNano(Date.now()),
          attributes: attrs([
            ['nokto.task_id', this.taskId],
            ['nokto.last_event', this.lastType ?? ''],
          ]),
          status: failedRun ? { code: 2, message: this.lastType ?? '' } : { code: 0 },
        });
      }
    }
    this.inflight = this.inflight.then(() => this.send());
    await this.inflight;
    return { sent: this.sent, failed: this.failed, lastError: this.lastError };
  }
}

/** Origin og sti, uten spørrestreng: URL-en kan bære et token. */
export function endpointLabel(url: string | null): string | null {
  if (url === null) return null;
  const u = new URL(url);
  return `${u.origin}${u.pathname}`;
}

export interface TelemetryReport {
  enabled: boolean;
  logs: string | null;
  traces: string | null;
  serviceName: string | null;
  /** Bare navnene; verdiene vises aldri. */
  headerNames: string[];
  detail: string;
}

/** For `doctor`: hva som er konfigurert. Mottakeren kontaktes ikke. */
export function describeTelemetry(otlp: OtlpSettings | undefined): TelemetryReport {
  if (otlp === undefined) {
    return {
      enabled: false,
      logs: null,
      traces: null,
      serviceName: null,
      headerNames: [],
      detail: 'OTEL_EXPORTER_OTLP_ENDPOINT er ikke satt: auditloggen skrives bare til fil.',
    };
  }
  return {
    enabled: true,
    logs: endpointLabel(otlp.logsUrl),
    traces: endpointLabel(otlp.tracesUrl),
    serviceName: otlp.serviceName,
    headerNames: Object.keys(otlp.headers),
    detail:
      'OTLP/HTTP JSON. Mottakeren kontaktes ikke av doctor; feil ved sending auditeres som telemetry_export_failed.',
  };
}
