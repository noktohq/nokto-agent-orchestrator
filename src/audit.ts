import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { redact } from './security/secretScan.js';

/** `prevHash` for den første hendelsen i en tom fil. */
export const AUDIT_GENESIS = '0'.repeat(64);

/** Feltene hashkjeden eier. Data med samme navn får prefikset `data.` (se record). */
const RESERVED_KEYS = new Set(['ts', 'taskId', 'type', 'seq', 'prevHash', 'hash']);

export interface AuditEvent {
  ts: string;
  taskId: string;
  type: string;
  /** Linjens indeks i filen, fra 0. */
  seq?: number;
  /** `hash` til forrige linje, SHA-256 av en eldre linje uten kjede, eller AUDIT_GENESIS. */
  prevHash?: string;
  /** SHA-256 av hendelsen som JSON uten `hash`. */
  hash?: string;
  [key: string]: unknown;
}

/**
 * Mottaker for hendelser utenfor filen (OpenTelemetry). `emit` får hendelsen etter at den er
 * skrevet og kan aldri stoppe skrivingen. `flush` sender det som står i kø.
 */
export interface AuditSink {
  emit(event: AuditEvent): void;
  flush(final: boolean): Promise<{ sent: number; failed: number; lastError: string | null }>;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Strukturert JSONL-auditlogg — én linje per hendelse, aldri overskrevet.
 *
 * - Alle strengfelt kjøres gjennom redact() før skriving, som andre forsvarslinje mot at en
 *   hemmelighet havner i loggen.
 * - Hver linje får `seq`, `prevHash` og `hash` (SHA-256-kjede, S15). `verifyAuditFile` oppdager
 *   en endret, fjernet, satt inn eller flyttet linje. En linje skrevet før kjeden fantes,
 *   kjedes inn med SHA-256 av linjeteksten.
 * - Hendelsene sendes også til eventuelle mottakere (OTLP). Feil der stopper aldri oppgaven.
 *
 * Én skriver per oppgave: kjøring, resume og publish holder oppgavens lås.
 */
export class AuditLog {
  private readonly filePath: string;
  private readonly taskId: string;
  private readonly sinks: readonly AuditSink[];
  /** Hale for kjeden: filstørrelse, hash og neste seq. Leses på nytt når filen er endret. */
  private tail: { size: number; hash: string; nextSeq: number; endsWithNewline: boolean } | null =
    null;

  constructor(auditDir: string, taskId: string, opts: { sinks?: readonly AuditSink[] } = {}) {
    if (!existsSync(auditDir)) mkdirSync(auditDir, { recursive: true });
    this.filePath = resolve(auditDir, `${taskId}.jsonl`);
    this.taskId = taskId;
    this.sinks = opts.sinks ?? [];
  }

  record(type: string, taskId: string, data: Record<string, unknown> = {}): AuditEvent {
    return this.append(type, taskId, data, true);
  }

  private append(
    type: string,
    taskId: string,
    data: Record<string, unknown>,
    emit: boolean
  ): AuditEvent {
    const tail = this.currentTail();
    const body: AuditEvent = {
      ts: new Date().toISOString(),
      taskId,
      type,
      ...withoutReservedKeys(redactDeep(data)),
      seq: tail.nextSeq,
      prevHash: tail.hash,
    };
    const hash = sha256Hex(JSON.stringify(body));
    const event: AuditEvent = { ...body, hash };
    const line = JSON.stringify(event);
    const text = (tail.endsWithNewline ? '' : '\n') + line + '\n';
    appendFileSync(this.filePath, text, 'utf8');
    this.tail = {
      size: tail.size + Buffer.byteLength(text, 'utf8'),
      hash,
      nextSeq: tail.nextSeq + 1,
      endsWithNewline: true,
    };
    for (const sink of emit ? this.sinks : []) {
      try {
        sink.emit(event);
      } catch {
        // En mottaker kan aldri stoppe auditeringen.
      }
    }
    return event;
  }

  /**
   * Sender det som står i kø hos mottakerne og avslutter dem. Feil skrives som
   * `telemetry_export_failed` i filen (ikke til mottakerne).
   */
  async close(): Promise<void> {
    for (const sink of this.sinks) {
      try {
        const result = await sink.flush(true);
        if (result.failed > 0) {
          this.writeLocalOnly('telemetry_export_failed', {
            sent: result.sent,
            failed: result.failed,
            lastError: result.lastError,
          });
        }
      } catch (err) {
        this.writeLocalOnly('telemetry_export_failed', {
          lastError: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /** Bare til filen: en eksportfeil sendes ikke dit den ikke kom fram. */
  private writeLocalOnly(type: string, data: Record<string, unknown>): void {
    this.append(type, this.taskId, data, false);
  }

  private currentTail(): { size: number; hash: string; nextSeq: number; endsWithNewline: boolean } {
    const size = existsSync(this.filePath) ? statSync(this.filePath).size : 0;
    if (this.tail !== null && this.tail.size === size) return this.tail;
    if (size === 0) {
      this.tail = { size: 0, hash: AUDIT_GENESIS, nextSeq: 0, endsWithNewline: true };
      return this.tail;
    }
    const raw = readFileSync(this.filePath, 'utf8');
    const lines = splitLines(raw);
    const last = lines[lines.length - 1] ?? '';
    this.tail = {
      size,
      hash: chainHashOf(last),
      nextSeq: lines.length,
      endsWithNewline: raw.endsWith('\n'),
    };
    return this.tail;
  }

  readAll(): AuditEvent[] {
    if (!existsSync(this.filePath)) return [];
    const raw = readFileSync(this.filePath, 'utf8');
    return splitLines(raw).map((line) => JSON.parse(line) as AuditEvent);
  }

  get path(): string {
    return this.filePath;
  }
}

function splitLines(raw: string): string[] {
  const lines = raw.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Hashen neste linje peker på: linjens `hash`, eller SHA-256 av teksten for en linje uten. */
function chainHashOf(line: string): string {
  try {
    const parsed = JSON.parse(line) as unknown;
    if (isChained(parsed)) return parsed.hash;
  } catch {
    // Ugyldig JSON: kjedes inn med teksten. verify melder linjen.
  }
  return sha256Hex(line);
}

function isChained(v: unknown): v is AuditEvent & { hash: string } {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && 'hash' in v;
}

function withoutReservedKeys(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    out[RESERVED_KEYS.has(k) ? `data.${k}` : k] = v;
  }
  return out;
}

function redactDeep(value: unknown): Record<string, unknown> {
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return redact(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        out[k] = walk(val);
      }
      return out;
    }
    return v;
  };
  return walk(value) as Record<string, unknown>;
}

export interface AuditVerifyIssue {
  /** Linjenummer i filen, fra 1. */
  line: number;
  reason: string;
}

export interface AuditVerifyResult {
  file: string;
  ok: boolean;
  lines: number;
  /** Linjer med hashkjede. */
  chained: number;
  /** Linjer skrevet før kjeden fantes (bare i starten av filen). */
  unchained: number;
  /** `hash` til siste linje: sammenlign med en kopi utenfor maskinen (OTLP). */
  head: string | null;
  issues: AuditVerifyIssue[];
}

/**
 * Kontrollerer kjeden i en auditfil. Oppdager en endret linje (innholdet stemmer ikke med
 * `hash`), en fjernet, satt inn eller flyttet linje (`prevHash` eller `seq` stemmer ikke) og
 * en linje uten kjede etter at kjeden har startet. Oppdager ikke at linjer er fjernet fra
 * slutten, eller at hele halen er skrevet om med nye hasher: sammenlign `head` med en kopi
 * utenfor maskinen.
 */
export function verifyAuditText(file: string, raw: string): AuditVerifyResult {
  const lines = splitLines(raw);
  const issues: AuditVerifyIssue[] = [];
  let prev = AUDIT_GENESIS;
  let chained = 0;
  let unchained = 0;
  let chainStarted = false;

  lines.forEach((line, index) => {
    const lineNo = index + 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      issues.push({ line: lineNo, reason: 'ikke gyldig JSON' });
      prev = sha256Hex(line);
      return;
    }
    if (!isChained(parsed)) {
      if (chainStarted) {
        issues.push({ line: lineNo, reason: 'mangler hash etter at kjeden startet' });
      } else {
        unchained += 1;
      }
      prev = sha256Hex(line);
      return;
    }
    chainStarted = true;
    chained += 1;
    const { hash, ...body } = parsed;
    if (typeof hash !== 'string' || sha256Hex(JSON.stringify(body)) !== hash) {
      issues.push({ line: lineNo, reason: 'innholdet stemmer ikke med hash: linjen er endret' });
    }
    if (body.prevHash !== prev) {
      issues.push({
        line: lineNo,
        reason: 'prevHash peker ikke på forrige linje: en linje er fjernet, satt inn eller flyttet',
      });
    }
    if (body.seq !== index) {
      issues.push({ line: lineNo, reason: `seq er ${String(body.seq)}, ventet ${index}` });
    }
    prev = typeof hash === 'string' ? hash : sha256Hex(line);
  });

  return {
    file,
    ok: issues.length === 0,
    lines: lines.length,
    chained,
    unchained,
    head: lines.length > 0 ? prev : null,
    issues,
  };
}

export function verifyAuditFile(path: string): AuditVerifyResult {
  return verifyAuditText(path, readFileSync(path, 'utf8'));
}

/**
 * Auditfilene `audit verify` kontrollerer: én oppgave, eller alle `*.jsonl` i katalogen og i
 * underkatalogene (dry-run har sitt eget navnerom). Karantenekatalogen har ingen `.jsonl`.
 */
export function auditFiles(auditDir: string, taskId?: string): string[] {
  if (taskId !== undefined) return [resolve(auditDir, `${taskId}.jsonl`)];
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      const full = resolve(dir, entry.name);
      if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(full);
      else if (entry.isDirectory() && depth < 1) walk(full, depth + 1);
    }
  };
  walk(auditDir, 0);
  return out;
}
