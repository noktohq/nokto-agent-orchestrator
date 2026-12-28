import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  RULES,
  SUITES,
  checkCounts,
  countsFromReport,
  type ReadmeFile,
  type TestCounts,
  type VitestJsonReport,
} from '../../scripts/testCounts.js';

const root = resolve(import.meta.dirname, '..', '..');

function report(overrides: Partial<VitestJsonReport> = {}): VitestJsonReport {
  return {
    numTotalTests: 12,
    numPassedTests: 10,
    numFailedTests: 0,
    numPendingTests: 2,
    numTodoTests: 0,
    testResults: [
      { name: '/repo/tests/a.test.ts', assertionResults: [{ status: 'passed' }] },
      {
        name: '/repo/tests/sandbox/docker.integration.test.ts',
        assertionResults: [{ status: 'passed' }, { status: 'skipped' }],
      },
      {
        name: '/repo/tests/sandbox/pipeline.integration.test.ts',
        assertionResults: [{ status: 'passed' }],
      },
    ],
    ...overrides,
  };
}

function counts(overrides: Partial<TestCounts> = {}): TestCounts {
  return {
    total: 12,
    passed: 10,
    skipped: 2,
    failed: 0,
    files: 2,
    dockerIntegration: 2,
    ...overrides,
  };
}

const texts: Record<ReadmeFile, string> = {
  'README.md': [
    'The suite has 9 tests in 1 files: 9 pass and 0 are skipped because reasons.',
    '| `pnpm run test`  | 9 passed, 0 skipped (1 test files) |',
    '| CLI contract test (claude 1, codex 2) | 3 passed |',
    '| Sandbox tests with Docker 1.0 | 4 passed (1 files, 1 against real Docker) |',
    '| gitleaks tests against gitleaks 8 | 5 passed |',
  ].join('\n'),
  'README.no.md': [
    'Testsuiten har 9 tester i 1 filer: 9 består, og 0 hoppes over fordi.',
    '| `pnpm run test` | 9 bestått, 0 hoppet over (1 testfiler) |',
    '| CLI-kontrakttest (claude 1, codex 2) | 3 bestått |',
    '| Sandbox-tester med Docker 1.0 | 4 bestått (1 filer, 1 mot ekte Docker) |',
    '| gitleaks-tester mot gitleaks 8 | 5 bestått |',
  ].join('\n'),
};

describe('countsFromReport', () => {
  it('leser totaler, filer og beståtte Docker-integrasjonstester', () => {
    expect(countsFromReport(report())).toEqual(counts({ files: 3 }));
  });

  it('regner todo som hoppet over og godtar Windows-stier', () => {
    const r = report({
      numPendingTests: 1,
      numTodoTests: 1,
      testResults: [
        {
          name: 'C:\\repo\\tests\\sandbox\\docker.integration.test.ts',
          assertionResults: [{ status: 'passed' }],
        },
      ],
    });
    expect(countsFromReport(r)).toMatchObject({ skipped: 2, files: 1, dockerIntegration: 1 });
  });
});

describe('checkCounts', () => {
  it('melder avvik og setter inn faktiske tall for main', () => {
    const { problems, updated } = checkCounts('main', counts(), texts);
    expect(problems).toHaveLength(4);
    expect(problems[0]).toContain('står 9/1/9/0, faktisk 12/2/10/2');
    expect(updated['README.md']).toContain(
      'The suite has 12 tests in 2 files: 10 pass and 2 are skipped'
    );
    expect(updated['README.md']).toContain('| 10 passed, 2 skipped (2 test files) |');
    expect(updated['README.no.md']).toContain(
      'Testsuiten har 12 tester i 2 filer: 10 består, og 2 hoppes over'
    );
    expect(updated['README.no.md']).toContain('| 10 bestått, 2 hoppet over (2 testfiler) |');
    // Andre suiters tall røres ikke.
    expect(updated['README.md']).toContain('| 3 passed |');
  });

  it('er stille når tallene stemmer', () => {
    const first = checkCounts('main', counts(), texts);
    expect(checkCounts('main', counts(), first.updated).problems).toEqual([]);
  });

  it('oppdaterer sandbox-raden med filer og Docker-integrasjonstester', () => {
    const c = counts({ passed: 40, skipped: 0, files: 7, dockerIntegration: 12 });
    const { updated } = checkCounts('sandbox', c, texts);
    expect(updated['README.md']).toContain('| 40 passed (7 files, 12 against real Docker) |');
    expect(updated['README.no.md']).toContain('| 40 bestått (7 filer, 12 mot ekte Docker) |');
  });

  it('avviser hoppede tester utenfor main: miljøet manglet noe', () => {
    const { problems } = checkCounts('contract', counts({ passed: 3, skipped: 1 }), texts);
    expect(problems.some((p) => p.includes('hoppet over i suiten contract'))).toBe(true);
  });

  it('avviser feilede tester og en suite uten beståtte tester', () => {
    expect(
      checkCounts('gitleaks', counts({ passed: 5, skipped: 0, failed: 1 }), texts).problems
    ).toContain('1 tester feilet.');
    expect(
      checkCounts('gitleaks', counts({ passed: 0, skipped: 0 }), texts).problems.some((p) =>
        p.includes('Ingen tester bestod')
      )
    ).toBe(true);
  });

  it('feiler når et mønster mangler eller finnes to ganger', () => {
    const missing = { ...texts, 'README.no.md': 'ingen tall her' };
    expect(checkCounts('gitleaks', counts({ passed: 5, skipped: 0 }), missing).problems).toContain(
      'README.no.md (Dokumentert bevis: gitleaks-tester): fant mønsteret 0 ganger, ventet 1.'
    );
    const twice = { ...texts, 'README.md': `${texts['README.md']}\n${texts['README.md']}` };
    expect(
      checkCounts('gitleaks', counts({ passed: 5, skipped: 0 }), twice).problems.some((p) =>
        p.includes('fant mønsteret 2 ganger')
      )
    ).toBe(true);
  });
});

describe('README-filene i repoet', () => {
  it('har hvert mønster nøyaktig én gang', () => {
    const real: Record<ReadmeFile, string> = {
      'README.md': readFileSync(resolve(root, 'README.md'), 'utf8'),
      'README.no.md': readFileSync(resolve(root, 'README.no.md'), 'utf8'),
    };
    for (const suite of SUITES) {
      for (const rule of RULES[suite]) {
        const hits = real[rule.file].match(new RegExp(rule.pattern.source, 'g'))?.length ?? 0;
        expect(hits, `${suite}: ${rule.file} (${rule.label})`).toBe(1);
      }
    }
  });
});
