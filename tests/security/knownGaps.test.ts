/**
 * Kjente sikkerhetshull fra revisjonen (desember 2026), skrevet som tester av ØNSKET atferd.
 *
 * `it.fails` betyr at testen forventes å feile i dag. Når et hull lukkes, begynner
 * `it.fails`-testen å feile; flytt den da til en vanlig test i modulens testfil og
 * fjern den herfra. Hver test viser til funn-ID (S/F) og veikart-ID (P0/P1).
 */
import { describe, expect, it } from 'vitest';
import { scanForSecrets } from '../../src/security/secretScan.js';
import { assertCommandAllowed } from '../../src/security/allowlist.js';
import { checkPathAgainstScope } from '../../src/security/scope.js';
import { parseReviewResult, reviewHasBlockers } from '../../src/orchestrator/reviewer.js';
import { parsePlan } from '../../src/orchestrator/planner.js';

describe('S6 / P0-5: hemmelighetsskanneren skal fange vanlige hemmeligheter', () => {
  // Bygget med konkatenering, så kildefilen selv ikke ser ut som en hemmelighet.
  const caught: Record<string, string> = {
    anthropic: 'sk-ant-' + 'api03-abcdefghijklmnopqrstuvwxyz0123456789',
    upper_assign: 'API_KEY=' + 'Zx8f3kLq9Pw2Rt7Yb4Nc6Vm1',
  };
  const missed: Record<string, string> = {
    stripe_live: 'const k = "sk_live_' + '51H8abcdefghijklmnopqrstuvwxYZ0123";',
    lowercase_assign: 'api_key = "' + 'Zx8f3kLq9Pw2Rt7Yb4Nc6Vm1"',
    camel_assign: 'const apiKey = "' + 'Zx8f3kLq9Pw2Rt7Yb4Nc6Vm1";',
    postgres_url: 'DATABASE_URL=postgres://admin:' + 'S3cr3tPassw0rd@db.example.com:5432/prod',
    npm_token: 'npm_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8',
    gitlab_pat: 'glpat-' + 'xxxxxxxxxxxxxxxxxxxx',
    jwt:
      'eyJhbGciOiJIUzI1NiJ9.' +
      'eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    aws_secret: 'aws_secret_access_key = ' + 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    github_pat_fine:
      'github_pat_' + '11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ',
  };

  for (const [name, sample] of Object.entries(caught)) {
    it(`fanger ${name}`, () => {
      expect(scanForSecrets(sample)).not.toEqual([]);
    });
  }
  for (const [name, sample] of Object.entries(missed)) {
    it.fails(`fanger ${name}`, () => {
      expect(scanForSecrets(sample)).not.toEqual([]);
    });
  }
});

describe('S10 / P0-7: agent- og CI-konfigurasjon skal være hard-blokkert også med allowedPaths ["**"]', () => {
  const everything = { allowedPaths: ['**'], disallowedPaths: [] };
  const blockedToday = ['.github/workflows/ci.yml', '.npmrc', '.env.production'];
  const allowedToday = [
    '.claude/settings.json',
    '.mcp.json',
    'CLAUDE.md',
    'AGENTS.md',
    '.gitlab-ci.yml',
    '.circleci/config.yml',
    'Jenkinsfile',
    'azure-pipelines.yml',
    'package.json',
    '.vscode/tasks.json',
    '.devcontainer/devcontainer.json',
    'Dockerfile',
    '.pre-commit-config.yaml',
    '.yarnrc.yml',
    'pnpm-workspace.yaml',
    '.gitlab/CODEOWNERS',
    'deploy/secrets.yaml',
    'id_rsa',
    'service-account.json',
  ];

  for (const path of blockedToday) {
    it(`blokkerer ${path}`, () => {
      expect(checkPathAgainstScope(path, everything)).not.toEqual([]);
    });
  }
  for (const path of allowedToday) {
    it.fails(`blokkerer ${path}`, () => {
      expect(checkPathAgainstScope(path, everything)).not.toEqual([]);
    });
  }
});

describe('F13 / P0-6: review skal feile lukket', () => {
  it.fails('approved: true med et critical-funn blokkerer', () => {
    const review = parseReviewResult(
      'claude',
      '{"approved":true,"findings":[{"severity":"critical","file":"a.ts","summary":"SQL injection"}]}'
    );
    expect(!review.approved || reviewHasBlockers(review)).toBe(true);
  });

  it.fails('approved: true med et major-funn blokkerer', () => {
    const review = parseReviewResult(
      'claude',
      '{"approved":true,"findings":[{"severity":"major","file":"a.ts","summary":"auth bypass"}]}'
    );
    expect(!review.approved || reviewHasBlockers(review)).toBe(true);
  });

  it.fails('funn som ikke er objekter avvises', () => {
    let rejected = false;
    try {
      rejected = !parseReviewResult('claude', '{"approved":true,"findings":["fritekst"]}').approved;
    } catch {
      rejected = true;
    }
    expect(rejected).toBe(true);
  });
});

describe('F12 / P1-1: planen skal valideres på type', () => {
  it.fails('steg og filer med feil type avvises', () => {
    expect(() =>
      parsePlan('{"summary":"s","steps":[42],"risks":[{"x":1}],"filesExpectedToChange":[7,null]}')
    ).toThrow();
  });
});

describe('S4 / S5 / P0-2: allowlisten skal begrense kodekjøring og mutasjoner', () => {
  const inWorktree = { cwd: '/wt', repoRoot: '/repo' };
  const inRoot = { cwd: '/repo', repoRoot: '/repo' };

  it('blokkerer curl og bash allerede i dag', () => {
    expect(() => assertCommandAllowed(['curl', 'https://example.com'], inWorktree)).toThrow();
    expect(() => assertCommandAllowed(['bash', '-c', 'id'], inWorktree)).toThrow();
  });

  const interpreterCalls: Array<[string, string[]]> = [
    ['node -e', ['node', '-e', 'require("child_process").execSync("id")']],
    ['npx -y <vilkårlig pakke>', ['npx', '-y', 'some-random-package']],
    ['python3 -c', ['python3', '-c', 'import os; os.system("id")']],
  ];
  for (const [name, argv] of interpreterCalls) {
    it.fails(`S4: blokkerer ${name}`, () => {
      expect(() => assertCommandAllowed(argv, inWorktree)).toThrow();
    });
  }

  const rootMutations: Array<[string, string[]]> = [
    ['git remote set-url', ['git', 'remote', 'set-url', 'origin', 'https://evil.example/x.git']],
    ['git fetch som overskriver main', ['git', 'fetch', 'origin', '+refs/heads/x:refs/heads/main']],
    ['git branch -f main', ['git', 'branch', '-f', 'main', 'HEAD~3']],
  ];
  for (const [name, argv] of rootMutations) {
    it.fails(`S5: blokkerer ${name} i repo-roten`, () => {
      expect(() => assertCommandAllowed(argv, inRoot)).toThrow();
    });
  }
});
