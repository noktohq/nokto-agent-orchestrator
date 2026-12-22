import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, verifyAuditFile } from '../../src/audit.js';
import {
  describeTelemetry,
  loadOtlpSettings,
  OtlpAuditSink,
  OtlpConfigError,
  parseOtlpHeaders,
  type OtlpSettings,
} from '../../src/telemetry/otlp.js';

describe('loadOtlpSettings', () => {
  it('uten endepunkt: null (ingen eksport)', () => {
    expect(loadOtlpSettings({})).toBeNull();
  });

  it('basisendepunkt gir /v1/logs og /v1/traces; egne endepunkter vinner', () => {
    expect(
      loadOtlpSettings({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318/' })
    ).toMatchObject({
      logsUrl: 'http://collector:4318/v1/logs',
      tracesUrl: 'http://collector:4318/v1/traces',
      serviceName: 'nokto-agent-orchestrator',
      timeoutMs: 10_000,
    });
    expect(
      loadOtlpSettings({
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'https://otel.example/traces',
        OTEL_SERVICE_NAME: 'agent-a',
      })
    ).toMatchObject({
      logsUrl: null,
      tracesUrl: 'https://otel.example/traces',
      serviceName: 'agent-a',
    });
  });

  it('avviser andre protokoller enn http/json, ugyldige URL-er og legitimasjon i URL-en', () => {
    const base = { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318' };
    expect(() => loadOtlpSettings({ ...base, OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc' })).toThrow(
      OtlpConfigError
    );
    expect(loadOtlpSettings({ ...base, OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json' })).not.toBeNull();
    expect(() => loadOtlpSettings({ OTEL_EXPORTER_OTLP_ENDPOINT: 'ftp://c' })).toThrow(
      OtlpConfigError
    );
    expect(() => loadOtlpSettings({ OTEL_EXPORTER_OTLP_ENDPOINT: 'ikke en url' })).toThrow(
      OtlpConfigError
    );
    expect(() => loadOtlpSettings({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://u:p@c:4318' })).toThrow(
      /OTEL_EXPORTER_OTLP_HEADERS/
    );
    expect(() => loadOtlpSettings({ ...base, OTEL_EXPORTER_OTLP_TIMEOUT: '0' })).toThrow(
      OtlpConfigError
    );
  });

  it('headere leses som nøkkel=verdi med URL-koding', () => {
    expect(parseOtlpHeaders('a=1, x-api-key=ab%3Dcd')).toEqual({ a: '1', 'x-api-key': 'ab=cd' });
    expect(() => parseOtlpHeaders('uten-likhetstegn')).toThrow(OtlpConfigError);
    expect(() => parseOtlpHeaders('ugyldig navn=1')).toThrow(OtlpConfigError);
  });

  it('doctor viser endepunkt uten spørrestreng og bare navnene på headerne', () => {
    const value = 'v-' + 'x'.repeat(8);
    const settings = loadOtlpSettings({
      OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example:4318?token=abc',
      OTEL_EXPORTER_OTLP_HEADERS: `x-api-key=${value}`,
    });
    const report = describeTelemetry(settings ?? undefined);
    expect(report).toMatchObject({
      enabled: true,
      logs: 'https://otel.example:4318/v1/logs',
      headerNames: ['x-api-key'],
    });
    expect(JSON.stringify(report)).not.toContain(value);
    expect(JSON.stringify(report)).not.toContain('token=abc');
    expect(describeTelemetry(undefined).enabled).toBe(false);
  });
});

interface Received {
  path: string;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown>;
}

describe('OtlpAuditSink mot en lokal OTLP/HTTP-mottaker', () => {
  let server: Server;
  let received: Received[];
  let status: number;
  let dir: string;
  let settings: OtlpSettings;

  beforeEach(async () => {
    received = [];
    status = 200;
    dir = mkdtempSync(resolve(tmpdir(), 'nokto-otlp-'));
    server = createServer((req, res) => {
      let data = '';
      req.on('data', (c: Buffer) => (data += c.toString('utf8')));
      req.on('end', () => {
        received.push({
          path: req.url ?? '',
          headers: req.headers,
          body: JSON.parse(data) as Record<string, unknown>,
        });
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    settings = {
      ...(loadOtlpSettings({
        OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}`,
        OTEL_EXPORTER_OTLP_HEADERS: 'x-tenant=nokto',
      }) as OtlpSettings),
    };
  });

  afterEach(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  function sendRun(): { log: AuditLog; sink: OtlpAuditSink } {
    const sink = new OtlpAuditSink(settings, 'task-otel');
    const log = new AuditLog(dir, 'task-otel', { sinks: [sink] });
    log.record('task_started', 'task-otel');
    log.record('provider_call', 'task-otel', {
      role: 'plan',
      provider: 'claude',
      model: 'model-x',
      cliVersion: '2.1.352 (Claude Code)',
      ok: true,
      costUsd: 0.25,
      inputTokens: 100,
      outputTokens: 20,
      durationMs: 1500,
      timedOut: false,
    });
    log.record('scope_violation', 'task-otel', { stage: 'before_push' });
    return { log, sink };
  }

  it('sender loggposter og spans som OTLP/JSON, med kjeden og en span per kall', async () => {
    const { log, sink } = sendRun();
    await log.close();

    const logs = received.find((r) => r.path === '/v1/logs');
    const traces = received.find((r) => r.path === '/v1/traces');
    expect(logs?.headers['content-type']).toBe('application/json');
    expect(logs?.headers['x-tenant']).toBe('nokto');

    const resourceLogs = (logs?.body.resourceLogs ?? []) as {
      resource: { attributes: { key: string; value: { stringValue?: string } }[] };
      scopeLogs: { logRecords: Record<string, unknown>[] }[];
    }[];
    expect(resourceLogs[0]?.resource.attributes).toContainEqual({
      key: 'service.name',
      value: { stringValue: 'nokto-agent-orchestrator' },
    });
    const records = resourceLogs[0]?.scopeLogs[0]?.logRecords ?? [];
    expect(records).toHaveLength(3);
    const events = log.readAll();
    const bodies = records.map((r) => JSON.parse((r.body as { stringValue: string }).stringValue));
    expect(bodies).toEqual(events);
    expect(records[2]).toMatchObject({ severityText: 'WARN', severityNumber: 13 });
    expect(records[1]?.attributes).toContainEqual({
      key: 'nokto.audit.hash',
      value: { stringValue: events[1]?.hash },
    });
    expect(records[0]).toMatchObject({ traceId: sink.traceId, spanId: sink.rootSpanId });

    const spans = (
      (traces?.body.resourceSpans ?? []) as { scopeSpans: { spans: Record<string, unknown>[] }[] }[]
    ).flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans));
    const call = spans.find((s) => s.name === 'provider_call plan');
    const rootSpan = spans.find((s) => s.name === 'task task-otel');
    expect(call).toMatchObject({
      traceId: sink.traceId,
      parentSpanId: sink.rootSpanId,
      kind: 3,
      status: { code: 1 },
    });
    expect(BigInt(String(call?.endTimeUnixNano)) - BigInt(String(call?.startTimeUnixNano))).toBe(
      1_500_000_000n
    );
    expect(call?.attributes).toContainEqual({
      key: 'nokto.cli_version',
      value: { stringValue: '2.1.352 (Claude Code)' },
    });
    expect(call?.attributes).toContainEqual({
      key: 'nokto.cost_usd',
      value: { doubleValue: 0.25 },
    });
    expect(rootSpan).toMatchObject({ spanId: sink.rootSpanId, status: { code: 2 } });
    expect(rootSpan?.parentSpanId).toBeUndefined();
    // Rotspanen dekker kallet, selv om kallet startet før sinken ble laget.
    expect(BigInt(String(rootSpan?.startTimeUnixNano))).toBeLessThanOrEqual(
      BigInt(String(call?.startTimeUnixNano))
    );
    expect(BigInt(String(rootSpan?.endTimeUnixNano))).toBeGreaterThanOrEqual(
      BigInt(String(call?.endTimeUnixNano))
    );

    expect(log.readAll().some((e) => e.type === 'telemetry_export_failed')).toBe(false);
    expect(verifyAuditFile(log.path).ok).toBe(true);
  });

  it('en mottaker som svarer 503, stopper ingenting; feilen står i auditfilen', async () => {
    status = 503;
    const { log } = sendRun();
    await log.close();
    expect(received.length).toBeGreaterThan(0);
    const failure = log.readAll().find((e) => e.type === 'telemetry_export_failed');
    expect(failure).toMatchObject({ sent: 0, failed: 5 });
    expect(String(failure?.lastError)).toContain('OTLP 503');
    expect(verifyAuditFile(log.path).ok).toBe(true);
  });

  it('en mottaker som ikke finnes, gir telemetry_export_failed, ikke et unntak', async () => {
    await new Promise<void>((r) => server.close(() => r()));
    server = createServer();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const unreachable = { ...settings, logsUrl: 'http://127.0.0.1:9/v1/logs', tracesUrl: null };
    const log = new AuditLog(dir, 'task-down', {
      sinks: [new OtlpAuditSink(unreachable, 'task-down')],
    });
    log.record('a', 'task-down');
    await expect(log.close()).resolves.toBeUndefined();
    expect(log.readAll().map((e) => e.type)).toEqual(['a', 'telemetry_export_failed']);
  });
});
