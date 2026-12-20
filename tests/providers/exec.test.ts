import { existsSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_CAPTURE_BYTES, runCommand } from '../../src/providers/exec.js';

// Testene gjelder prosesskontroll, ikke allowlisten (som nekter `node -e`, se allowlist.test.ts).
const opts = {
  cwd: process.cwd(),
  repoRoot: '/ingen-repo-rot',
  timeoutMs: 20_000,
  skipAllowlist: true,
};

describe('runCommand (ekte prosess)', () => {
  it('dekoder et flerbytetegn som deles over to skrivinger riktig', async () => {
    // «æ» = C3 A6, skrevet som to separate biter med pause imellom.
    const res = await runCommand(
      [
        'node',
        '-e',
        'process.stdout.write(Buffer.from([0xc3]));setTimeout(()=>process.stdout.write(Buffer.from([0xa6])),50)',
      ],
      opts
    );
    expect(res.ok).toBe(true);
    expect(res.stdout).toBe('æ');
    expect(res.stdout).not.toContain('�');
    expect(res.stdoutTruncated).toBe(false);
  });

  it('teller fangstgrensen i byte og markerer avkortet output', async () => {
    // 1,1 M tegn «æ» = 2,2 MB > MAX_CAPTURE_BYTES, men færre tegn enn grensen.
    const res = await runCommand(
      ['node', '-e', "process.stdout.write('æ'.repeat(1_100_000))"],
      opts
    );
    expect(res.stdoutTruncated).toBe(true);
    expect(Buffer.byteLength(res.stdout, 'utf8')).toBeLessThanOrEqual(MAX_CAPTURE_BYTES + 3);
  });
});

/** Lever prosessen? En zombie (Z) teller som død: den kjører ikke og venter bare på å bli høstet. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
    return state !== 'Z' && state !== 'X';
  } catch {
    return true;
  }
}

async function waitUntilDead(pid: number, ms = 3_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (!isAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !isAlive(pid);
}

const posix = process.platform !== 'win32';
const fast = { ...opts, killGraceMs: 300, closeGraceMs: 300 };

describe.runIf(posix)('runCommand prosesskontroll (ekte prosesser)', () => {
  const stray: number[] = [];
  afterEach(() => {
    for (const pid of stray.splice(0)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // allerede borte
      }
    }
  });

  it('dreper en prosess som ignorerer SIGTERM (eskalerer til SIGKILL)', async () => {
    const started = Date.now();
    const res = await runCommand(
      ['node', '-e', 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'],
      { ...fast, timeoutMs: 300 }
    );
    expect(res.timedOut).toBe(true);
    expect(res.ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('dreper barnebarn ved timeout (hele prosessgruppen)', async () => {
    const res = await runCommand(
      [
        'node',
        '-e',
        'const c=require("child_process").spawn("sleep",["30"],{stdio:"ignore"});console.log(c.pid);setInterval(()=>{},1000)',
      ],
      { ...fast, timeoutMs: 500 }
    );
    expect(res.timedOut).toBe(true);
    const grandchild = Number(res.stdout.trim());
    expect(grandchild).toBeGreaterThan(0);
    stray.push(grandchild);
    expect(await waitUntilDead(grandchild)).toBe(true);
  });

  it('rydder bakgrunnsprosesser når hovedprosessen avslutter normalt', async () => {
    const started = Date.now();
    // Barnebarnet arver stdout: uten opprydding ville 'close' vente i 30 s.
    const res = await runCommand(
      [
        'node',
        '-e',
        'const c=require("child_process").spawn("sleep",["30"],{stdio:"inherit"});c.unref();console.log(c.pid)',
      ],
      { ...fast, timeoutMs: 20_000 }
    );
    expect(res.ok).toBe(true);
    expect(res.timedOut).toBe(false);
    const grandchild = Number(res.stdout.trim());
    stray.push(grandchild);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(await waitUntilDead(grandchild)).toBe(true);
  });

  it.runIf(existsSync('/usr/bin/setsid'))(
    'løser løftet selv når en prosess utenfor gruppen holder stdout åpen',
    async () => {
      const started = Date.now();
      const res = await runCommand(
        [
          'node',
          '-e',
          'const c=require("child_process").spawn("setsid",["sleep","30"],{stdio:"inherit"});c.unref();console.log(c.pid)',
        ],
        { ...fast, timeoutMs: 20_000 }
      );
      const escaped = Number(res.stdout.trim());
      if (escaped > 0) stray.push(escaped);
      expect(res.exitCode).toBe(0);
      expect(Date.now() - started).toBeLessThan(5_000);
    }
  );
});

describe.runIf(posix)('runCommand avbrudd via signal (kansellering, frist)', () => {
  it('et avbrutt signal stopper prosessgruppen og gir aborted', async () => {
    const controller = new AbortController();
    const pending = runCommand(
      ['node', '-e', 'console.log(process.pid);setInterval(()=>{},1000)'],
      { ...fast, signal: controller.signal }
    );
    await new Promise((r) => setTimeout(r, 300));
    controller.abort();
    const res = await pending;
    expect(res.ok).toBe(false);
    expect(res.aborted).toBe(true);
    expect(res.timedOut).toBe(false);
    const pid = Number(res.stdout.trim());
    expect(await waitUntilDead(pid)).toBe(true);
  });

  it('et signal som allerede er avbrutt, starter ingen prosess', async () => {
    const controller = new AbortController();
    controller.abort();
    const res = await runCommand(['node', '-e', 'require("fs").writeFileSync("/dev/stderr","x")'], {
      ...fast,
      signal: controller.signal,
    });
    expect(res.aborted).toBe(true);
    expect(res.durationMs).toBe(0);
  });

  it('input sendes på stdin', async () => {
    const res = await runCommand(
      [
        'node',
        '-e',
        'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>process.stdout.write(String(d.length)))',
      ],
      { ...fast, input: 'x'.repeat(500_000) }
    );
    expect(res.ok).toBe(true);
    expect(res.stdout).toBe('500000');
  });
});
