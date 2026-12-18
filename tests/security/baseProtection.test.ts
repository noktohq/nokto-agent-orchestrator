import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OrchestratorConfig } from '../../src/config.js';
import {
  assertBaseBranchProtected,
  BaseBranchProtectionError,
  checkBaseBranchProtection,
  evaluateBranchProtection,
} from '../../src/security/baseProtection.js';

function config(overrides: Partial<OrchestratorConfig> = {}): OrchestratorConfig {
  return {
    repoRoot: '/ikke/brukt',
    stateDir: '/ikke/brukt/state',
    auditDir: '/ikke/brukt/audit',
    worktreeDir: '/ikke/brukt/wt',
    claudeBin: 'claude',
    claudeModel: undefined,
    claudeMaxBudgetUsd: undefined,
    claudeTimeoutSec: 900,
    codexBin: 'codex',
    codexModel: undefined,
    codexSandbox: 'workspace-write',
    codexTimeoutSec: 1800,
    geminiApiKey: undefined,
    geminiModel: 'gemini-3.5-flash',
    geminiTimeoutSec: 600,
    githubToken: 'test-token',
    githubApiBase: 'https://api.github.test',
    githubOwner: 'eier',
    githubRepo: 'repo',
    ...overrides,
  };
}

const prRule = { type: 'pull_request', parameters: { required_approving_review_count: 1 } };
const nonFastForward = { type: 'non_fast_forward' };

describe('evaluateBranchProtection', () => {
  it('ruleset med PR-krav (1 godkjenning) og non_fast_forward er nok', () => {
    const result = evaluateBranchProtection(
      { status: 'ok', rules: [prRule, nonFastForward] },
      { status: 'unprotected' }
    );
    expect(result.ok).toBe(true);
    expect(result.sources).toEqual(['ruleset:pull_request', 'ruleset:non_fast_forward']);
    expect(result.problems).toEqual([]);
  });

  it('PR-krav uten godkjenning holder ikke', () => {
    const result = evaluateBranchProtection(
      {
        status: 'ok',
        rules: [
          { type: 'pull_request', parameters: { required_approving_review_count: 0 } },
          nonFastForward,
        ],
      },
      { status: 'unprotected' }
    );
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual([expect.stringMatching(/godkjenning/)]);
  });

  it('ubeskyttet gren gir begge problemene (probe S2)', () => {
    const result = evaluateBranchProtection({ status: 'ok', rules: [] }, { status: 'unprotected' });
    expect(result.ok).toBe(false);
    expect(result.problems).toHaveLength(2);
  });

  it('klassisk beskyttelse med godkjenning og uten force-push er nok, men advarer om admins', () => {
    const result = evaluateBranchProtection(
      { status: 'ok', rules: [] },
      {
        status: 'protected',
        protection: {
          required_pull_request_reviews: { required_approving_review_count: 1 },
          allow_force_pushes: { enabled: false },
          enforce_admins: { enabled: false },
        },
      }
    );
    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([expect.stringMatching(/administratorer/)]);
  });

  it('klassisk beskyttelse som tillater force-push holder ikke', () => {
    const result = evaluateBranchProtection(
      { status: 'ok', rules: [] },
      {
        status: 'protected',
        protection: {
          required_pull_request_reviews: { required_approving_review_count: 2 },
          allow_force_pushes: { enabled: true },
          enforce_admins: { enabled: true },
        },
      }
    );
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual([expect.stringMatching(/Force-push/)]);
  });

  it('ukjent status feiler lukket og oppgir årsaken', () => {
    const result = evaluateBranchProtection(
      { status: 'unknown', reason: 'rulesets: HTTP 500' },
      { status: 'unknown', reason: 'klassisk beskyttelse: HTTP 403' }
    );
    expect(result.ok).toBe(false);
    expect(result.problems.at(-1)).toMatch(/HTTP 500.*HTTP 403/);
  });

  it('ruleset som oppfyller kravene holder selv om klassisk status er ukjent (403)', () => {
    const result = evaluateBranchProtection(
      { status: 'ok', rules: [prRule, nonFastForward] },
      { status: 'unknown', reason: 'klassisk beskyttelse: HTTP 403' }
    );
    expect(result.ok).toBe(true);
  });
});

describe('checkBaseBranchProtection (mot stubbet GitHub-API)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubFetch(
    handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>
  ): ReturnType<typeof vi.fn> {
    const fn = vi.fn((input: string | URL | Request, init?: RequestInit) =>
      Promise.resolve(handler(String(input), init))
    );
    vi.stubGlobal('fetch', fn);
    return fn;
  }

  it('uten GITHUB_TOKEN: ikke ok, og ingen nettverkskall', async () => {
    const fetchFn = stubFetch(() => new Response('[]'));
    const report = await checkBaseBranchProtection(config({ githubToken: undefined }), 'main');
    expect(report.ok).toBe(false);
    expect(report.problems).toEqual([expect.stringMatching(/GITHUB_TOKEN/)]);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('leser rulesets og klassisk beskyttelse, med URL-kodet grennavn', async () => {
    const fetchFn = stubFetch((url) => {
      if (url.includes('/rules/branches/')) {
        return new Response(JSON.stringify([prRule, nonFastForward]), { status: 200 });
      }
      return new Response(JSON.stringify({ message: 'Branch not protected' }), { status: 404 });
    });
    const report = await checkBaseBranchProtection(config(), 'release/1.0');

    expect(report).toMatchObject({ ok: true, repo: 'eier/repo', branch: 'release/1.0' });
    const urls = fetchFn.mock.calls.map((c) => String(c[0]));
    expect(urls).toContain(
      'https://api.github.test/repos/eier/repo/rules/branches/release%2F1.0?per_page=100'
    );
    expect(urls).toContain(
      'https://api.github.test/repos/eier/repo/branches/release%2F1.0/protection'
    );
    const headers = (fetchFn.mock.calls[0]?.[1] as RequestInit).headers as Record<string, string>;
    expect(headers['Authorization']).toBe('Bearer test-token');
  });

  it('403 fra begge endepunktene gir ikke ok', async () => {
    stubFetch(
      () => new Response(JSON.stringify({ message: 'Resource not accessible' }), { status: 403 })
    );
    const report = await checkBaseBranchProtection(config(), 'main');
    expect(report.ok).toBe(false);
    expect(report.problems.join(' ')).toMatch(/HTTP 403/);
  });

  it('404 uten "Branch not protected" tolkes ikke som ubeskyttet, men som ukjent', async () => {
    stubFetch((url) =>
      url.includes('/rules/branches/')
        ? new Response('[]', { status: 200 })
        : new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 })
    );
    const report = await checkBaseBranchProtection(config(), 'main');
    expect(report.ok).toBe(false);
    expect(report.problems.join(' ')).toMatch(/klassisk beskyttelse: HTTP 404/);
  });

  it('nettverksfeil gir ikke ok', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('ECONNRESET')))
    );
    const report = await checkBaseBranchProtection(config(), 'main');
    expect(report.ok).toBe(false);
    expect(report.problems.join(' ')).toMatch(/ECONNRESET/);
  });

  it('assertBaseBranchProtected kaster med veiledning om ruleset og overstyring', async () => {
    stubFetch((url) =>
      url.includes('/rules/branches/')
        ? new Response('[]', { status: 200 })
        : new Response(JSON.stringify({ message: 'Branch not protected' }), { status: 404 })
    );
    const err = await assertBaseBranchProtected(config(), 'main').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BaseBranchProtectionError);
    expect(String((err as Error).message)).toMatch(/eier\/repo.*--allow-unprotected-base/s);
  });
});
