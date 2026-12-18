import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { resolve } from 'node:path';
import { TASK_ID_PATTERN, taskStateSchema, type TaskState } from '../types.js';

/** Felles base for feil fra statuslageret. Meldingene er ment for operatøren. */
export class TaskStoreError extends Error {}
export class TaskNotFoundError extends TaskStoreError {}
export class InvalidTaskIdError extends TaskStoreError {}
export class TaskLockedError extends TaskStoreError {}
export class TaskStateCorruptError extends TaskStoreError {}

/** Kaster InvalidTaskIdError for alt som ikke er en gyldig kontrakt-id (bl.a. `/`, `..`, tom). */
export function assertValidTaskId(taskId: string): void {
  if (typeof taskId !== 'string' || !TASK_ID_PATTERN.test(taskId)) {
    throw new InvalidTaskIdError(
      `Ugyldig oppgave-id "${String(taskId)}": må være lowercase kebab-case, 2-63 tegn.`
    );
  }
}

interface LockInfo {
  pid: number;
  host: string;
  acquiredAt: string;
}

/** En låsfil uten lesbart innhold regnes først som foreldet når den er så gammel. */
const UNREADABLE_LOCK_GRACE_MS = 10_000;

/** Holdt lås for én oppgave. `release()` er idempotent. */
export interface TaskLock {
  readonly taskId: string;
  release(): void;
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: prosessen finnes, men tilhører en annen bruker.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Persistent oppgavestatus på disk — JSON per oppgave, atomisk skriving
 * (tmp-fil + rename) slik at en krasjet kjøring aldri etterlater en
 * korrupt statusfil. Gjør resume mulig: status leses tilbake akkurat
 * slik den var ved siste vellykkede lagring.
 *
 * Integritet:
 * - Oppgave-id valideres mot kontraktens mønster før den blir en filsti.
 * - `acquireLock()` gir én kjøring per oppgave om gangen (eksklusiv låsfil).
 * - `load()` validerer innholdet med zod og kaster ved korrupt eller manipulert status.
 */
export class TaskStore {
  constructor(private readonly stateDir: string) {
    if (!existsSync(stateDir)) mkdirSync(stateDir, { recursive: true });
  }

  /** Eget statuslager under denne katalogen, f.eks. for dry-run (`namespace('dry-run')`). */
  namespace(name: string): TaskStore {
    assertValidTaskId(name);
    return new TaskStore(resolve(this.stateDir, name));
  }

  private pathFor(taskId: string): string {
    assertValidTaskId(taskId);
    return resolve(this.stateDir, `${taskId}.json`);
  }

  private lockPathFor(taskId: string): string {
    assertValidTaskId(taskId);
    return resolve(this.stateDir, `${taskId}.lock`);
  }

  exists(taskId: string): boolean {
    return existsSync(this.pathFor(taskId));
  }

  save(state: TaskState): void {
    const path = this.pathFor(state.contract.id);
    const tmpPath = `${path}.tmp-${process.pid}`;
    writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf8');
    renameSync(tmpPath, path);
  }

  load(taskId: string): TaskState {
    const path = this.pathFor(taskId);
    if (!existsSync(path)) {
      throw new TaskNotFoundError(`Ingen lagret oppgave med id "${taskId}"`);
    }
    return this.parse(path, taskId);
  }

  list(): TaskState[] {
    if (!existsSync(this.stateDir)) return [];
    return readdirSync(this.stateDir)
      .filter((f) => f.endsWith('.json') && !f.includes('.tmp-'))
      .map((f) => this.parse(resolve(this.stateDir, f), f.slice(0, -'.json'.length)));
  }

  /**
   * Tar eksklusiv lås for en oppgave (`<id>.lock`, opprettet med O_EXCL). Kaster
   * TaskLockedError når en annen levende prosess holder den. En lås etter en prosess som
   * ikke lenger finnes på samme vert, regnes som foreldet og tas over.
   */
  acquireLock(taskId: string): TaskLock {
    const path = this.lockPathFor(taskId);
    const info: LockInfo = {
      pid: process.pid,
      host: hostname(),
      acquiredAt: new Date().toISOString(),
    };

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(path, 'wx');
        try {
          writeFileSync(fd, JSON.stringify(info), 'utf8');
        } finally {
          closeSync(fd);
        }
        let released = false;
        return {
          taskId,
          release: () => {
            if (released) return;
            released = true;
            try {
              const current = JSON.parse(readFileSync(path, 'utf8')) as Partial<LockInfo>;
              if (current.pid === info.pid && current.host === info.host) unlinkSync(path);
            } catch {
              // Låsen er allerede borte.
            }
          },
        };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }

      const inode = this.lockInode(path);
      const holder = this.readLock(path);
      const stale =
        holder === null
          ? this.lockAgeMs(path) > UNREADABLE_LOCK_GRACE_MS
          : holder.host === info.host && holder.pid !== process.pid && !processIsAlive(holder.pid);
      if (attempt === 0 && stale) {
        // Foreldet lås (død prosess på samme vert, eller uleselig og gammel): fjern og prøv
        // én gang til. Inode sjekkes rett før sletting, så en lås en annen prosess nettopp
        // har tatt over ikke slettes. Restvinduet mellom sjekk og sletting er mikrosekunder.
        try {
          if (inode !== null && this.lockInode(path) === inode) unlinkSync(path);
        } catch {
          // En annen prosess kan ha ryddet den samtidig.
        }
        continue;
      }
      throw new TaskLockedError(
        `Oppgave "${taskId}" kjøres allerede` +
          (holder ? ` (pid ${holder.pid} på ${holder.host}, siden ${holder.acquiredAt})` : '') +
          `. Vent til den er ferdig, eller fjern ${path} dersom prosessen er borte.`
      );
    }
    throw new TaskLockedError(`Kunne ikke ta lås for oppgave "${taskId}" (${path}).`);
  }

  private lockInode(path: string): number | null {
    try {
      return statSync(path).ino;
    } catch {
      return null;
    }
  }

  private lockAgeMs(path: string): number {
    try {
      return Date.now() - statSync(path).mtimeMs;
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  }

  private readLock(path: string): LockInfo | null {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<LockInfo>;
      if (typeof parsed.pid !== 'number' || typeof parsed.host !== 'string') return null;
      return { pid: parsed.pid, host: parsed.host, acquiredAt: String(parsed.acquiredAt ?? '') };
    } catch {
      return null;
    }
  }

  private parse(path: string, taskId: string): TaskState {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(path, 'utf8'));
    } catch (err) {
      throw new TaskStateCorruptError(
        `Statusfilen for "${taskId}" er ikke gyldig JSON (${path}): ${String(err)}`
      );
    }
    const parsed = taskStateSchema.safeParse(raw);
    if (!parsed.success) {
      const issues = parsed.error.issues
        .slice(0, 5)
        .map((i) => `${i.path.join('.') || '(rot)'}: ${i.message}`)
        .join('; ');
      throw new TaskStateCorruptError(
        `Statusfilen for "${taskId}" har ugyldig innhold (${path}): ${issues}`
      );
    }
    if (parsed.data.contract.id !== taskId) {
      throw new TaskStateCorruptError(
        `Statusfilen ${path} tilhører oppgave "${parsed.data.contract.id}", ikke "${taskId}".`
      );
    }
    return parsed.data as unknown as TaskState;
  }
}
