import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { fakeConfig as baseConfig } from '../helpers/config.js';
import type { ProviderRequest, ProviderResponse } from '../../src/providers/provider.js';

const runClaudeMock = vi.fn<(req: ProviderRequest) => Promise<ProviderResponse>>();
vi.mock('../../src/providers/registry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/providers/registry.js')>()),
  getProvider: (name: string) => ({ name, canWrite: true, run: runClaudeMock }),
}));

const { validatePlan } = await import('../../src/orchestrator/validator.js');
const { emptyResponse, ProviderCallError } = await import('../../src/providers/provider.js');

function claudeSays(text: string, costUsd = 0): ProviderResponse {
  return emptyResponse('claude', { ok: true, text, costUsd });
}

// Midlertidig repo-rot med en reell profilfil — utløser LLM-sjekken via
// AGENT_PROFILE_FILES uten avhengighet til noe eksternt repo.
const profileRepoRoot = mkdtempSync(resolve(tmpdir(), 'validator-profiles-'));
writeFileSync(
  resolve(profileRepoRoot, 'quality-profile.md'),
  '# Kvalitetsprofil\nAll kode skal ha tester.\n',
  'utf8'
);

afterAll(() => {
  rmSync(profileRepoRoot, { recursive: true, force: true });
});

function contract() {
  return {
    id: 'validator-test',
    title: 'x',
    goal: 'x',
    scope: {
      description: 'x',
      allowedPaths: ['src/**'],
      disallowedPaths: ['src/secret/**'],
      allowProtectedPaths: [],
      immutablePaths: [],
    },
    acceptanceCriteria: ['x'],
    testRequirements: { commands: ['pnpm run lint'], mustPass: true },
    constraints: {
      maxRetries: 2,
      timeoutMinutes: 30,
      allowedImplementers: ['claude' as const],
      reviewers: ['claude' as const, 'gemini' as const],
      secondaryReviewers: ['codex' as const, 'gemini' as const],
      requireIndependentReview: true,
    },
    git: { baseBranch: 'main', branchPrefix: 'agent/' },
    metadata: { labels: [] },
  };
}

function fakeConfig(repoRoot = '/nonexistent-repo-root-for-tests') {
  return { config: baseConfig({ repoRoot }), taskId: 'validator-test' };
}

describe('validatePlan — statisk sjekk (kjøres alltid, uansett Claude-tilgjengelighet)', () => {
  afterEach(() => {
    runClaudeMock.mockReset();
  });

  it('avviser filer utenfor allowedPaths uten å spørre Claude', async () => {
    const plan = { summary: 'x', steps: [], risks: [], filesExpectedToChange: ['other/file.ts'] };
    const result = await validatePlan(fakeConfig(), contract(), plan);
    expect(result.approved).toBe(false);
    expect(result.reasons.some((r) => r.includes('utenfor tillatt scope'))).toBe(true);
    expect(runClaudeMock).not.toHaveBeenCalled();
  });

  it('avviser filer som matcher disallowedPaths', async () => {
    const plan = {
      summary: 'x',
      steps: [],
      risks: [],
      filesExpectedToChange: ['src/secret/key.ts'],
    };
    const result = await validatePlan(fakeConfig(), contract(), plan);
    expect(result.approved).toBe(false);
    expect(result.reasons.some((r) => r.includes('forbudt sti'))).toBe(true);
  });

  it('avviser absolutte stier og path-traversal', async () => {
    const plan1 = { summary: 'x', steps: [], risks: [], filesExpectedToChange: ['/etc/passwd'] };
    expect((await validatePlan(fakeConfig(), contract(), plan1)).approved).toBe(false);

    const plan2 = {
      summary: 'x',
      steps: [],
      risks: [],
      filesExpectedToChange: ['src/../../../etc/passwd'],
    };
    expect((await validatePlan(fakeConfig(), contract(), plan2)).approved).toBe(false);
  });

  it('avviser alltid-blokkerte stier (.env, .github/workflows)', async () => {
    const c = contract();
    c.scope.allowedPaths = ['**'];
    const plan = {
      summary: 'x',
      steps: [],
      risks: [],
      filesExpectedToChange: ['.github/workflows/ci.yml'],
    };
    const result = await validatePlan(fakeConfig(), c, plan);
    expect(result.approved).toBe(false);
    expect(result.reasons.some((r) => r.includes('alltid blokkert'))).toBe(true);
  });

  it('tillater .env.example som unntak fra .env-blokkering', async () => {
    const c = contract();
    c.scope.allowedPaths = ['**'];
    const plan = { summary: 'x', steps: [], risks: [], filesExpectedToChange: ['.env.example'] };
    runClaudeMock.mockResolvedValue(claudeSays('{"approved": true, "reasons": []}'));
    const result = await validatePlan(fakeConfig(), c, plan);
    expect(result.approved).toBe(true);
    expect(result.reasons.some((r) => r.includes('alltid blokkert'))).toBe(false);
  });

  it('avviser en plan som inneholder noe som ligner en hemmelighet', async () => {
    const plan = {
      summary: 'Sett GITHUB_TOKEN=ghp_' + 'a'.repeat(36),
      steps: [],
      risks: [],
      filesExpectedToChange: ['src/x.ts'],
    };
    const c = contract();
    c.scope.allowedPaths = ['src/**'];
    const result = await validatePlan(fakeConfig(), c, plan);
    expect(result.approved).toBe(false);
    expect(result.reasons.some((r) => r.includes('hemmelighet'))).toBe(true);
  });
});

describe('validatePlan — LLM-sjekk mot profilfiler (AGENT_PROFILE_FILES)', () => {
  afterEach(() => {
    runClaudeMock.mockReset();
    delete process.env.AGENT_PROFILE_FILES;
  });

  it('godtar en gyldig plan når Claude svarer approved: true, og leser konfigurerte profilfiler', async () => {
    process.env.AGENT_PROFILE_FILES = 'quality-profile.md';
    runClaudeMock.mockResolvedValue(
      claudeSays('{"approved": true, "reasons": ["ser bra ut"]}', 0.01)
    );
    const plan = { summary: 'x', steps: [], risks: [], filesExpectedToChange: ['src/x.ts'] };
    const result = await validatePlan(fakeConfig(profileRepoRoot), contract(), plan);
    expect(result).toEqual({ approved: true, reasons: ['ser bra ut'] });
    expect(runClaudeMock).toHaveBeenCalledTimes(1);
    const req = runClaudeMock.mock.calls[0]?.[0];
    expect(req?.prompt).toContain('quality-profile.md');
    expect(req).toMatchObject({ role: 'validate', cwd: profileRepoRoot });
    expect(req?.jsonSchema).toBeDefined();
  });

  it('godkjenner aldri uten svar: et kall som feiler, kaster', async () => {
    process.env.AGENT_PROFILE_FILES = 'quality-profile.md';
    runClaudeMock.mockResolvedValue(
      emptyResponse('claude', { timedOut: true, errorTail: 'timeout' })
    );
    const plan = { summary: 'x', steps: [], risks: [], filesExpectedToChange: ['src/x.ts'] };
    await expect(
      validatePlan(fakeConfig(profileRepoRoot), contract(), plan)
    ).rejects.toBeInstanceOf(ProviderCallError);
  });

  it('et svar med feil form godkjennes ikke', async () => {
    process.env.AGENT_PROFILE_FILES = 'quality-profile.md';
    runClaudeMock.mockResolvedValue(claudeSays('{"approved": "ja"}'));
    const plan = { summary: 'x', steps: [], risks: [], filesExpectedToChange: ['src/x.ts'] };
    await expect(validatePlan(fakeConfig(profileRepoRoot), contract(), plan)).rejects.toThrow(
      /feil form|gyldig JSON/
    );
  });

  it('godkjenner med kun statisk validering når ingen profiler er konfigurert', async () => {
    const plan = { summary: 'x', steps: [], risks: [], filesExpectedToChange: ['src/x.ts'] };
    const result = await validatePlan(fakeConfig(profileRepoRoot), contract(), plan);
    expect(result.approved).toBe(true);
    expect(runClaudeMock).not.toHaveBeenCalled();
  });
});
