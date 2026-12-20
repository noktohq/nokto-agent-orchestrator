import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AUDIT_GENESIS,
  AuditLog,
  auditFiles,
  sha256Hex,
  verifyAuditFile,
  type AuditEvent,
  type AuditSink,
} from '../src/audit.js';

const root = resolve(import.meta.dirname, '..');

describe('AuditLog: hashkjede (P1-4 / S15)', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(resolve(tmpdir(), 'nokto-audit-'));
    file = resolve(dir, 'task-a.jsonl');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function writeThree(): AuditEvent[] {
    const log = new AuditLog(dir, 'task-a');
    return [
      log.record('task_started', 'task-a', { n: 1 }),
      log.record('provider_call', 'task-a', { provider: 'claude', costUsd: 0.12 }),
      log.record('phase_changed', 'task-a', { phase: 'failed' }),
    ];
  }

  function lines(): string[] {
    return readFileSync(file, 'utf8').trimEnd().split('\n');
  }

  function rewrite(next: string[]): void {
    writeFileSync(file, next.join('\n') + '\n', 'utf8');
  }

  it('kjeder hendelsene med seq, prevHash og hash, og verify godtar filen', () => {
    const events = writeThree();
    expect(events.map((e) => e.seq)).toEqual([0, 1, 2]);
    expect(events[0]?.prevHash).toBe(AUDIT_GENESIS);
    expect(events[1]?.prevHash).toBe(events[0]?.hash);
    expect(events[2]?.prevHash).toBe(events[1]?.hash);
    const { hash, ...body } = events[1] as AuditEvent;
    expect(hash).toBe(sha256Hex(JSON.stringify(body)));

    const result = verifyAuditFile(file);
    expect(result).toMatchObject({ ok: true, lines: 3, chained: 3, unchained: 0 });
    expect(result.head).toBe(events[2]?.hash);
  });

  it('akseptansekriterium: endring av én linje oppdages', () => {
    writeThree();
    const l = lines();
    l[1] = (l[1] ?? '').replace('0.12', '0.01');
    rewrite(l);
    const result = verifyAuditFile(file);
    expect(result.ok).toBe(false);
    expect(result.issues).toEqual([
      { line: 2, reason: 'innholdet stemmer ikke med hash: linjen er endret' },
    ]);
  });

  it('en endret linje med ny hash avsløres av neste linjes prevHash', () => {
    writeThree();
    const l = lines();
    const event = JSON.parse(l[1] ?? '') as AuditEvent;
    const body: Record<string, unknown> = { ...event };
    delete body.hash;
    const forged = { ...body, costUsd: 0.01 };
    l[1] = JSON.stringify({ ...forged, hash: sha256Hex(JSON.stringify(forged)) });
    rewrite(l);
    const result = verifyAuditFile(file);
    expect(result.ok).toBe(false);
    expect(result.issues.map((i) => i.line)).toEqual([3]);
    expect(result.issues[0]?.reason).toContain('prevHash');
  });

  it('fjernet, satt inn og flyttet linje oppdages', () => {
    writeThree();
    const l = lines();

    rewrite([l[0] ?? '', l[2] ?? '']);
    expect(verifyAuditFile(file).ok).toBe(false);

    rewrite([l[0] ?? '', l[0] ?? '', l[1] ?? '', l[2] ?? '']);
    expect(verifyAuditFile(file).ok).toBe(false);

    rewrite([l[1] ?? '', l[0] ?? '', l[2] ?? '']);
    expect(verifyAuditFile(file).ok).toBe(false);
  });

  it('ugyldig JSON og en linje uten kjede etter at kjeden startet meldes', () => {
    writeThree();
    const l = lines();
    rewrite([l[0] ?? '', '{ikke json', JSON.stringify({ ts: 'x', taskId: 'task-a', type: 'y' })]);
    const reasons = verifyAuditFile(file).issues.map((i) => i.reason);
    expect(reasons).toContain('ikke gyldig JSON');
    expect(reasons).toContain('mangler hash etter at kjeden startet');
  });

  it('en eldre fil uten kjede kjedes inn videre, og verify teller linjene', () => {
    const legacy = [
      JSON.stringify({ ts: '2026-11-01T00:00:00.000Z', taskId: 'task-a', type: 'old_1' }),
      JSON.stringify({ ts: '2026-11-01T00:00:01.000Z', taskId: 'task-a', type: 'old_2' }),
    ];
    rewrite(legacy);
    const event = new AuditLog(dir, 'task-a').record('resumed', 'task-a');
    expect(event.seq).toBe(2);
    expect(event.prevHash).toBe(sha256Hex(legacy[1] ?? ''));
    expect(verifyAuditFile(file)).toMatchObject({ ok: true, chained: 1, unchained: 2 });
  });

  it('en ny instans (resume) fortsetter kjeden, også når filen mangler siste linjeskift', () => {
    writeThree();
    writeFileSync(file, readFileSync(file, 'utf8').trimEnd(), 'utf8');
    const event = new AuditLog(dir, 'task-a').record('resumed', 'task-a');
    expect(event.seq).toBe(3);
    expect(verifyAuditFile(file)).toMatchObject({ ok: true, lines: 4 });
  });

  it('data kan ikke overstyre kjedefeltene eller type', () => {
    const log = new AuditLog(dir, 'task-a');
    const event = log.record('x', 'task-a', { hash: 'h', seq: 99, type: 'y', prevHash: 'p' });
    expect(event).toMatchObject({ type: 'x', seq: 0, 'data.hash': 'h', 'data.type': 'y' });
    expect(verifyAuditFile(file).ok).toBe(true);
  });

  it('en mottaker som kaster, stopper ikke skrivingen; eksportfeil skrives bare til filen', async () => {
    const emitted: string[] = [];
    const sink: AuditSink = {
      emit: (e) => {
        emitted.push(e.type);
        throw new Error('nede');
      },
      flush: async () => ({ sent: 1, failed: 2, lastError: 'OTLP 503' }),
    };
    const log = new AuditLog(dir, 'task-a', { sinks: [sink] });
    log.record('a', 'task-a');
    await log.close();
    expect(emitted).toEqual(['a']);
    const types = log.readAll().map((e) => e.type);
    expect(types).toEqual(['a', 'telemetry_export_failed']);
    expect(log.readAll()[1]).toMatchObject({ failed: 2, lastError: 'OTLP 503' });
    expect(verifyAuditFile(file).ok).toBe(true);
  });

  it('auditFiles finner oppgavens fil eller alle, også i dry-run-navnerommet', () => {
    writeThree();
    mkdirSync(resolve(dir, 'dry-run'));
    writeFileSync(resolve(dir, 'dry-run', 'task-b.jsonl'), '', 'utf8');
    mkdirSync(resolve(dir, 'quarantine'));
    writeFileSync(resolve(dir, 'quarantine', 'x.bundle'), '', 'utf8');
    expect(auditFiles(dir, 'task-a')).toEqual([file]);
    expect(auditFiles(dir)).toEqual([resolve(dir, 'dry-run', 'task-b.jsonl'), file]);
  });
});

describe('CLI: audit verify', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(resolve(tmpdir(), 'nokto-audit-cli-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function cli(...args: string[]) {
    return spawnSync(
      process.execPath,
      ['--import', 'tsx', resolve(root, 'src/cli.ts'), 'audit', 'verify', ...args],
      { cwd: root, encoding: 'utf8', env: { ...process.env, AGENT_ORCH_REPO_ROOT: root } }
    );
  }

  it('exit 0 for en hel kjede og exit 1 når én linje er endret', () => {
    const log = new AuditLog(dir, 'task-c');
    log.record('a', 'task-c', { v: 1 });
    log.record('b', 'task-c', { v: 2 });
    const ok = cli('--file', log.path);
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.stdout)).toMatchObject([{ ok: true, lines: 2 }]);

    const text = readFileSync(log.path, 'utf8').replace('"v":1', '"v":3');
    writeFileSync(log.path, text, 'utf8');
    const bad = cli('--file', log.path);
    expect(bad.status).toBe(1);
    expect(JSON.parse(bad.stdout)[0].issues[0]).toEqual({
      line: 1,
      reason: 'innholdet stemmer ikke med hash: linjen er endret',
    });
  });
});
