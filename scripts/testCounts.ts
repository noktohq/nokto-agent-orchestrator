/**
 * P1-6: testtallene i README.md og README.no.md skal komme fra en faktisk testkjøring.
 *
 *   tsx scripts/testCounts.ts --suite <main|contract|sandbox|gitleaks> --report <vitest.json> [--write]
 *
 * Leser Vitests JSON-rapport (`--reporter=json --outputFile.json=<fil>`), sammenligner med
 * tallene i begge README-filene og feiler med exit 1 ved avvik. `--write` skriver de faktiske
 * tallene inn i stedet og formaterer filene med Prettier. En suite som ikke er `main`, må ha
 * kjørt uten hoppede tester: ellers manglet miljøet (Docker, CLI-er, gitleaks), og tallet
 * beviser ingenting.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SUITES = ['main', 'contract', 'sandbox', 'gitleaks'] as const;
export type Suite = (typeof SUITES)[number];

export interface VitestJsonReport {
  numTotalTests: number;
  numPassedTests: number;
  numFailedTests: number;
  numPendingTests: number;
  numTodoTests: number;
  testResults: { name: string; assertionResults: { status: string }[] }[];
}

export interface TestCounts {
  total: number;
  passed: number;
  skipped: number;
  failed: number;
  files: number;
  /** Beståtte tester i tests/sandbox/*.integration.test.ts (mot ekte Docker). */
  dockerIntegration: number;
}

export function countsFromReport(report: VitestJsonReport): TestCounts {
  const docker = report.testResults.filter((r) =>
    /tests\/sandbox\/[^/]+\.integration\.test\.ts$/.test(r.name.replaceAll('\\', '/'))
  );
  return {
    total: report.numTotalTests,
    passed: report.numPassedTests,
    skipped: report.numPendingTests + report.numTodoTests,
    failed: report.numFailedTests,
    files: report.testResults.length,
    dockerIntegration: docker
      .flatMap((r) => r.assertionResults)
      .filter((a) => a.status === 'passed').length,
  };
}

export type ReadmeFile = 'README.md' | 'README.no.md';

interface CountRule {
  file: ReadmeFile;
  label: string;
  /** Hver `(\d+)`-gruppe svarer til ett tall i `values`, i samme rekkefølge. */
  pattern: RegExp;
  values: (c: TestCounts) => number[];
}

export const RULES: Record<Suite, CountRule[]> = {
  main: [
    {
      file: 'README.md',
      label: 'Testing',
      pattern: /The suite has (\d+) tests in (\d+) files: (\d+) pass and (\d+) are skipped/d,
      values: (c) => [c.total, c.files, c.passed, c.skipped],
    },
    {
      file: 'README.md',
      label: 'Evidence: pnpm run test',
      pattern: /\| `pnpm run test` +\| (\d+) passed, (\d+) skipped \((\d+) test files\)/d,
      values: (c) => [c.passed, c.skipped, c.files],
    },
    {
      file: 'README.no.md',
      label: 'Testing',
      pattern: /Testsuiten har (\d+) tester i (\d+) filer: (\d+) består, og (\d+) hoppes over/d,
      values: (c) => [c.total, c.files, c.passed, c.skipped],
    },
    {
      file: 'README.no.md',
      label: 'Dokumentert bevis: pnpm run test',
      pattern: /\| `pnpm run test` +\| (\d+) bestått, (\d+) hoppet over \((\d+) testfiler\)/d,
      values: (c) => [c.passed, c.skipped, c.files],
    },
  ],
  contract: [
    {
      file: 'README.md',
      label: 'Evidence: CLI contract test',
      pattern: /\| CLI contract test \([^)]*\) +\| (\d+) passed/d,
      values: (c) => [c.passed],
    },
    {
      file: 'README.no.md',
      label: 'Dokumentert bevis: CLI-kontrakttest',
      pattern: /\| CLI-kontrakttest \([^)]*\) +\| (\d+) bestått/d,
      values: (c) => [c.passed],
    },
  ],
  sandbox: [
    {
      file: 'README.md',
      label: 'Evidence: sandbox tests',
      pattern:
        /\| Sandbox tests with Docker [^|]*\| (\d+) passed \((\d+) files, (\d+) against real Docker\)/d,
      values: (c) => [c.passed, c.files, c.dockerIntegration],
    },
    {
      file: 'README.no.md',
      label: 'Dokumentert bevis: sandbox-tester',
      pattern:
        /\| Sandbox-tester med Docker [^|]*\| (\d+) bestått \((\d+) filer, (\d+) mot ekte Docker\)/d,
      values: (c) => [c.passed, c.files, c.dockerIntegration],
    },
  ],
  gitleaks: [
    {
      file: 'README.md',
      label: 'Evidence: gitleaks tests',
      pattern: /\| gitleaks tests against gitleaks [^|]*\| (\d+) passed/d,
      values: (c) => [c.passed],
    },
    {
      file: 'README.no.md',
      label: 'Dokumentert bevis: gitleaks-tester',
      pattern: /\| gitleaks-tester mot gitleaks [^|]*\| (\d+) bestått/d,
      values: (c) => [c.passed],
    },
  ],
};

export interface CountCheckResult {
  /** Avvik og strukturfeil; tom når alt stemmer. */
  problems: string[];
  /** Filinnhold med de faktiske tallene satt inn. */
  updated: Record<ReadmeFile, string>;
}

/**
 * Sammenligner tallene i README-tekstene med `counts`. Ren funksjon: leser og skriver ingen
 * filer. Et mønster som ikke finnes nøyaktig én gang, er en feil: da har teksten endret seg,
 * og sjekken må følge etter.
 */
export function checkCounts(
  suite: Suite,
  counts: TestCounts,
  texts: Record<ReadmeFile, string>
): CountCheckResult {
  const problems: string[] = [];
  if (counts.failed > 0) problems.push(`${counts.failed} tester feilet.`);
  if (suite !== 'main' && counts.skipped > 0) {
    problems.push(
      `${counts.skipped} tester ble hoppet over i suiten ${suite}; miljøet manglet noe, og tallene beviser ingenting.`
    );
  }
  if (counts.passed === 0) problems.push(`Ingen tester bestod i suiten ${suite}.`);

  const updated = { ...texts };
  for (const rule of RULES[suite]) {
    const text = updated[rule.file];
    const global = new RegExp(rule.pattern.source, 'g');
    const hits = text.match(global)?.length ?? 0;
    if (hits !== 1) {
      problems.push(`${rule.file} (${rule.label}): fant mønsteret ${hits} ganger, ventet 1.`);
      continue;
    }
    const match = rule.pattern.exec(text);
    const indices = match?.indices;
    if (!match || !indices) continue;
    const expected = rule.values(counts);
    const actual = match.slice(1).map((v) => Number(v));
    if (actual.join(',') !== expected.join(',')) {
      problems.push(
        `${rule.file} (${rule.label}): står ${actual.join('/')}, faktisk ${expected.join('/')}.`
      );
    }
    // Bytt tallene bakfra, så indeksene foran forblir gyldige.
    let next = text;
    for (let i = expected.length; i >= 1; i--) {
      const span = indices[i];
      if (!span) continue;
      next = next.slice(0, span[0]) + String(expected[i - 1]) + next.slice(span[1]);
    }
    updated[rule.file] = next;
  }
  return { problems, updated };
}

function parseArgs(argv: string[]): { suite: Suite; report: string; write: boolean } {
  let suite: string | undefined;
  let report: string | undefined;
  let write = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') continue;
    else if (arg === '--suite') suite = argv[++i];
    else if (arg === '--report') report = argv[++i];
    else if (arg === '--write') write = true;
    else throw new Error(`Ukjent argument: ${arg ?? ''}`);
  }
  if (!SUITES.includes(suite as Suite)) {
    throw new Error(`--suite må være ${SUITES.join(', ')}.`);
  }
  if (!report) throw new Error('--report <vitest.json> mangler.');
  return { suite: suite as Suite, report, write };
}

async function main(): Promise<number> {
  const { suite, report, write } = parseArgs(process.argv.slice(2));
  const root = resolve(fileURLToPath(import.meta.url), '..', '..');
  const json = JSON.parse(readFileSync(resolve(report), 'utf8')) as VitestJsonReport;
  const counts = countsFromReport(json);
  const files: ReadmeFile[] = ['README.md', 'README.no.md'];
  const texts = Object.fromEntries(
    files.map((f) => [f, readFileSync(resolve(root, f), 'utf8')])
  ) as Record<ReadmeFile, string>;
  const { problems, updated } = checkCounts(suite, counts, texts);
  const summary = `${suite}: ${counts.passed} bestått, ${counts.skipped} hoppet over, ${counts.failed} feilet, ${counts.files} filer`;

  if (write) {
    const structural = problems.filter((p) => !p.includes(': står '));
    if (structural.length > 0) {
      for (const p of structural) process.stderr.write(`${p}\n`);
      return 1;
    }
    const prettier = await import('prettier');
    for (const f of files) {
      if (updated[f] === texts[f]) continue;
      const path = resolve(root, f);
      const options = (await prettier.resolveConfig(path)) ?? {};
      writeFileSync(path, await prettier.format(updated[f], { ...options, filepath: path }));
      process.stdout.write(`Oppdatert ${f}\n`);
    }
    process.stdout.write(`${summary}\n`);
    return 0;
  }

  if (problems.length > 0) {
    for (const p of problems) process.stderr.write(`${p}\n`);
    process.stderr.write(
      `Testtallene i README stemmer ikke (${summary}). Kjør testene med JSON-rapport og "pnpm run test:counts --suite ${suite} --report <fil> --write".\n`
    );
    return 1;
  }
  process.stdout.write(`Testtallene i README stemmer (${summary}).\n`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(2);
    }
  );
}
