import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  InvalidTaskIdError,
  TaskLockedError,
  TaskNotFoundError,
  TaskStateCorruptError,
  TaskStore,
} from '../../src/orchestrator/taskStore.js';
import type { TaskState } from '../../src/types.js';

function fakeState(id: string, phase: TaskState['phase'] = 'created'): TaskState {
  return {
    contract: {
      id,
      title: 'Test',
      goal: 'Test',
      scope: {
        description: 'x',
        allowedPaths: ['a/**'],
        disallowedPaths: [],
        allowProtectedPaths: [],
        immutablePaths: [],
      },
      acceptanceCriteria: ['x'],
      testRequirements: { commands: ['pnpm run lint'], mustPass: true },
      constraints: {
        maxRetries: 2,
        timeoutMinutes: 30,
        allowedImplementers: ['codex', 'claude'],
        reviewers: ['claude', 'gemini'],
        secondaryReviewers: ['codex', 'gemini'],
        requireIndependentReview: true,
      },
      git: { baseBranch: 'main', branchPrefix: 'agent/' },
      metadata: { labels: [] },
    },
    phase,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    attempts: [],
    prUrl: null,
    cancelled: false,
    dryRun: false,
  };
}

describe('TaskStore', () => {
  let dir: string;
  let store: TaskStore;

  beforeEach(() => {
    dir = mkdtempSync(resolve(tmpdir(), 'nokto-taskstore-'));
    store = new TaskStore(dir);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('exists() er false før noe er lagret', () => {
    expect(store.exists('foo')).toBe(false);
  });

  it('lagrer og laster tilbake identisk status', () => {
    const state = fakeState('foo', 'planning');
    store.save(state);
    expect(store.exists('foo')).toBe(true);
    expect(store.load('foo')).toEqual(state);
  });

  it('overskriver ved ny lagring uten å etterlate en korrupt fil (atomisk skriving)', () => {
    store.save(fakeState('foo', 'created'));
    store.save(fakeState('foo', 'completed'));
    expect(store.load('foo').phase).toBe('completed');
  });

  it('kaster TaskNotFoundError for ukjent id', () => {
    expect(() => store.load('mangler')).toThrow(TaskNotFoundError);
  });

  it('list() returnerer alle lagrede oppgaver', () => {
    store.save(fakeState('oppgave-a'));
    store.save(fakeState('oppgave-b'));
    const all = store.list();
    expect(all.map((s) => s.contract.id).sort()).toEqual(['oppgave-a', 'oppgave-b']);
  });

  it('list() returnerer tom liste når ingenting er lagret', () => {
    expect(store.list()).toEqual([]);
  });

  describe('oppgave-id (probe STORE)', () => {
    it.each(['../x', '../../etc/passwd', 'a/b', '', 'A', 'x', '-ab', 'ab-', 'a'.repeat(64)])(
      'avviser "%s" før den blir en filsti',
      (id) => {
        expect(() => store.load(id)).toThrow(InvalidTaskIdError);
        expect(() => store.exists(id)).toThrow(InvalidTaskIdError);
        expect(() => store.acquireLock(id)).toThrow(InvalidTaskIdError);
        expect(() => store.save(fakeState(id))).toThrow(InvalidTaskIdError);
      }
    );

    it('skriver aldri utenfor statuskatalogen', () => {
      expect(() => store.save(fakeState('../utenfor'))).toThrow(InvalidTaskIdError);
      expect(existsSync(resolve(dir, '..', 'utenfor.json'))).toBe(false);
    });
  });

  describe('validering ved lasting', () => {
    it('ugyldig JSON gir TaskStateCorruptError', () => {
      writeFileSync(resolve(dir, 'foo.json'), '{ ikke json', 'utf8');
      expect(() => store.load('foo')).toThrow(TaskStateCorruptError);
    });

    it('feil form gir TaskStateCorruptError med feltsti', () => {
      const bad = { ...fakeState('foo'), phase: 'hacked', attempts: 'ikke en liste' };
      writeFileSync(resolve(dir, 'foo.json'), JSON.stringify(bad), 'utf8');
      expect(() => store.load('foo')).toThrow(/phase|attempts/);
    });

    it('kontrakt med annen id enn filnavnet gir TaskStateCorruptError', () => {
      writeFileSync(resolve(dir, 'foo.json'), JSON.stringify(fakeState('bar')), 'utf8');
      expect(() => store.load('foo')).toThrow(TaskStateCorruptError);
    });

    it('list() feiler høyt på en korrupt fil i stedet for å hoppe over den', () => {
      store.save(fakeState('foo'));
      writeFileSync(resolve(dir, 'bar.json'), '[]', 'utf8');
      expect(() => store.list()).toThrow(TaskStateCorruptError);
    });

    it('ukjente felt beholdes gjennom load og save', () => {
      const withExtra = { ...fakeState('foo'), ekstra: { beholdes: true } };
      writeFileSync(resolve(dir, 'foo.json'), JSON.stringify(withExtra), 'utf8');
      const loaded = store.load('foo');
      store.save(loaded);
      expect(JSON.parse(readFileSync(resolve(dir, 'foo.json'), 'utf8')).ekstra).toEqual({
        beholdes: true,
      });
    });
  });

  describe('lås', () => {
    it('en andre lås for samme oppgave avvises mens den første holdes', () => {
      const lock = store.acquireLock('foo');
      expect(() => store.acquireLock('foo')).toThrow(TaskLockedError);
      lock.release();
      store.acquireLock('foo').release();
    });

    it('låser er per oppgave', () => {
      const a = store.acquireLock('foo');
      const b = store.acquireLock('bar');
      a.release();
      b.release();
    });

    it('release() er idempotent og fjerner bare egen lås', () => {
      const lock = store.acquireLock('foo');
      lock.release();
      const other = store.acquireLock('foo');
      lock.release();
      expect(() => store.acquireLock('foo')).toThrow(TaskLockedError);
      other.release();
    });

    it('foreldet lås fra en død prosess på samme vert tas over', () => {
      const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
      expect(dead.pid).toBeGreaterThan(0);
      writeFileSync(
        resolve(dir, 'foo.lock'),
        JSON.stringify({ pid: dead.pid, host: hostname(), acquiredAt: 'før' }),
        'utf8'
      );
      store.acquireLock('foo').release();
    });

    it('lås fra en annen vert tas ikke over', () => {
      writeFileSync(
        resolve(dir, 'foo.lock'),
        JSON.stringify({ pid: 1, host: 'annen-vert', acquiredAt: 'før' }),
        'utf8'
      );
      expect(() => store.acquireLock('foo')).toThrow(/annen-vert/);
    });

    it('en fersk, uleselig låsfil (under skriving) respekteres', () => {
      writeFileSync(resolve(dir, 'foo.lock'), '', 'utf8');
      expect(() => store.acquireLock('foo')).toThrow(TaskLockedError);
    });

    it('en gammel, uleselig låsfil ryddes og låsen tas', () => {
      const path = resolve(dir, 'foo.lock');
      writeFileSync(path, 'søppel', 'utf8');
      const old = new Date(Date.now() - 60_000);
      utimesSync(path, old, old);
      store.acquireLock('foo').release();
    });
  });

  it('namespace() gir et separat lager i en underkatalog', () => {
    const dry = store.namespace('dry-run');
    dry.save(fakeState('foo', 'completed'));
    expect(store.exists('foo')).toBe(false);
    expect(dry.load('foo').phase).toBe('completed');
    expect(store.list()).toEqual([]);
    expect(() => store.namespace('../ut')).toThrow(InvalidTaskIdError);
  });
});
