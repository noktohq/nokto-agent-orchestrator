import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../../src/audit.js';
import { HostRunner, openRunner, SandboxUnavailableError } from '../../src/sandbox/runner.js';
import type { OrchestratorConfig } from '../../src/config.js';

describe('openRunner', () => {
  let dir: string;
  let config: OrchestratorConfig;
  let audit: AuditLog;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    dir = mkdtempSync(resolve(tmpdir(), 'nokto-runner-'));
    config = { repoRoot: dir, auditDir: dir } as OrchestratorConfig;
    audit = new AuditLog(dir, 'runner-test');
    for (const k of ['AGENT_SANDBOX_DOCKER_BIN', 'AGENT_SANDBOX_IMAGE']) saved[k] = process.env[k];
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('unsafeHost gir vertsrunneren og auditeres som sandbox_disabled', async () => {
    const runner = await openRunner(config, 'runner-test', { unsafeHost: true }, audit);
    expect(runner).toBeInstanceOf(HostRunner);
    expect(runner.kind).toBe('host');
    expect(runner.agentBin('claude', '/opt/claude')).toBe('/opt/claude');
    await runner.close();
    const events = audit.readAll();
    expect(events.map((e) => e.type)).toEqual(['sandbox_disabled']);
  });

  it('uten Docker feiler den lukket og auditeres som sandbox_unavailable', async () => {
    process.env.AGENT_SANDBOX_DOCKER_BIN = resolve(dir, 'finnes-ikke-docker');
    await expect(openRunner(config, 'runner-test', {}, audit)).rejects.toBeInstanceOf(
      SandboxUnavailableError
    );
    const events = audit.readAll();
    expect(events.map((e) => e.type)).toEqual(['sandbox_unavailable']);
    expect(String(events[0]?.['reason'])).toMatch(/Docker svarer ikke/);
  });

  it('ugyldig sandbox-konfig feiler lukket', async () => {
    process.env.AGENT_SANDBOX_IMAGE = '--privileged';
    await expect(openRunner(config, 'runner-test', {}, audit)).rejects.toBeInstanceOf(
      SandboxUnavailableError
    );
    expect(audit.readAll().map((e) => e.type)).toEqual(['sandbox_unavailable']);
  });
});
