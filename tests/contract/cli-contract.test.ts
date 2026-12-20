import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildClaudeArgv, claudeArgvOptions } from '../../src/providers/claude.js';
import { buildCodexArgv } from '../../src/providers/codex.js';
import { extractVersion, TESTED_CLI_VERSIONS } from '../../src/providers/cliVersions.js';
import { PLAN_JSON_SCHEMA, REVIEW_JSON_SCHEMA } from '../../src/orchestrator/schemas.js';

/**
 * Kontrakttest: orkestratorens FAKTISKE argv kjøres mot de ekte CLI-ene, i nøyaktig
 * versjonene i cliVersions.ts. Prompten går på stdin, som i orkestratoren. Testen sjekker
 * at argumentene tolkes (ikke at modellen svarer), og gjør aldri et betalt kall:
 *
 * - Codex kjøres uten innlogging (tom CODEX_HOME). Etter vellykket argumenttolking stopper
 *   den på "Not logged in". En argumentfeil gir exit 2 før det.
 * - Claude kjøres med tomt miljø og ANTHROPIC_BASE_URL mot en lokal stub som svarer 401.
 *   At stubben får en forespørsel med prompten fra stdin, beviser at argv er tolket og at
 *   stdin leses. Med --json-schema sjekkes også at skjemaet havner i forespørselen. En
 *   argumentfeil gir "unknown option"/"is invalid" og ingen forespørsel.
 *
 * Kjøres med NOKTO_CLI_CONTRACT=1 (CI-jobben "CLI contract"). Binærer kan overstyres med
 * AGENT_CLAUDE_BIN / AGENT_CODEX_BIN.
 */
const enabled = process.env.NOKTO_CLI_CONTRACT === '1';
const claudeBin = process.env.AGENT_CLAUDE_BIN ?? 'claude';
const codexBin = process.env.AGENT_CODEX_BIN ?? 'codex';
const repoDir = fileURLToPath(new URL('../..', import.meta.url));

/** Minimalt miljø: ingen nøkler, tokens eller proxy-variabler arves. */
function bareEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, LANG: 'C.UTF-8', ...extra };
}

const CODEX_PARSE_ERROR = /unexpected argument|invalid value|Usage: codex/i;
const CLAUDE_PARSE_ERROR = /unknown option|is invalid|error: option|error: too many arguments/i;

function runCodexArgv(argv: string[], home: string, input = '') {
  const [bin, ...args] = argv;
  const res = spawnSync(bin as string, args, {
    cwd: repoDir,
    env: bareEnv(home, { CODEX_HOME: home }),
    input,
    encoding: 'utf8',
    timeout: 60_000,
  });
  const output = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
  return {
    status: res.status,
    output,
    parsed: res.status !== 2 && !CODEX_PARSE_ERROR.test(output),
  };
}

interface ClaudeProbe {
  reachedApi: boolean;
  exitCode: number | null;
  output: string;
}

/**
 * Starter claude med `input` på stdin, venter til stubben har fått en hel forespørsel eller
 * prosessen avslutter, og dreper den.
 */
function probeClaude(
  argv: string[],
  home: string,
  baseUrl: string,
  hits: () => number,
  input = ''
) {
  return new Promise<ClaudeProbe>((resolveProbe) => {
    const [bin, ...args] = argv;
    const child = spawn(bin as string, args, {
      cwd: repoDir,
      env: bareEnv(home, {
        ANTHROPIC_BASE_URL: baseUrl,
        ANTHROPIC_API_KEY: 'contract-test-stub',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_AUTOUPDATER: '1',
      }),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
    let output = '';
    child.stdout.on('data', (d: Buffer) => (output += d.toString('utf8')));
    child.stderr.on('data', (d: Buffer) => (output += d.toString('utf8')));
    let done = false;
    const stop = (reachedApi: boolean, exitCode: number | null) => {
      if (done) return;
      done = true;
      clearInterval(poll);
      clearTimeout(deadline);
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // allerede borte
      }
      resolveProbe({ reachedApi, exitCode, output });
    };
    const poll = setInterval(() => {
      if (hits() > 0) stop(true, null);
    }, 100);
    const deadline = setTimeout(() => stop(hits() > 0, null), 60_000);
    child.on('exit', (code) => setTimeout(() => stop(hits() > 0, code), 200));
  });
}

describe.runIf(enabled)('CLI-kontrakt: codex', () => {
  let home: string;
  beforeAll(() => {
    home = mkdtempSync(resolve(tmpdir(), 'nokto-contract-codex-'));
  });
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  it(`installert versjon er ${TESTED_CLI_VERSIONS.codex}`, () => {
    const res = spawnSync(codexBin, ['--version'], { encoding: 'utf8', env: bareEnv(home) });
    expect(extractVersion(res.stdout)).toBe(TESTED_CLI_VERSIONS.codex);
  });

  it.each(['read-only', 'workspace-write'] as const)(
    'orkestratorens argv tolkes, prompt på stdin (sandbox=%s)',
    (sandbox) => {
      const argv = buildCodexArgv(
        { codexBin, codexModel: undefined },
        { cwd: repoDir, sandbox, outputFile: resolve(home, 'out.txt') }
      );
      expect(argv.at(-1)).toBe('-');
      const res = runCodexArgv(argv, home, 'kontrakttest');
      expect(res.parsed, res.output).toBe(true);
    }
  );

  it.each([
    ['plan', PLAN_JSON_SCHEMA],
    ['review', REVIEW_JSON_SCHEMA],
  ] as const)('--output-schema med %s-skjemaet tolkes', (name, schema) => {
    const schemaFile = resolve(home, `${name}.schema.json`);
    writeFileSync(schemaFile, JSON.stringify(schema));
    const argv = buildCodexArgv(
      { codexBin, codexModel: undefined },
      { cwd: repoDir, sandbox: 'read-only', outputFile: resolve(home, 'out.txt'), schemaFile }
    );
    expect(argv).toContain('--output-schema');
    const res = runCodexArgv(argv, home, 'kontrakttest');
    expect(res.parsed, res.output).toBe(true);
  });

  it('selvsjekk: den gamle rekkefølgen (-a etter exec) oppdages som argumentfeil', () => {
    const res = runCodexArgv(
      [codexBin, 'exec', 'x', '-C', repoDir, '-s', 'read-only', '-a', 'never', '--json'],
      home
    );
    expect(res.parsed, res.output).toBe(false);
  });
});

describe.runIf(enabled)('CLI-kontrakt: claude', () => {
  let home: string;
  let server: Server;
  let baseUrl: string;
  let hitCount = 0;
  let bodies: string[] = [];

  beforeAll(async () => {
    home = mkdtempSync(resolve(tmpdir(), 'nokto-contract-claude-'));
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (d: Buffer) => (body += d.toString('utf8')));
      req.on('end', () => {
        bodies.push(body);
        hitCount += 1;
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            type: 'error',
            error: { type: 'authentication_error', message: 'contract test stub' },
          })
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(home, { recursive: true, force: true });
  });

  it(`installert versjon er ${TESTED_CLI_VERSIONS.claude}`, () => {
    const res = spawnSync(claudeBin, ['--version'], { encoding: 'utf8', env: bareEnv(home) });
    expect(extractVersion(res.stdout)).toBe(TESTED_CLI_VERSIONS.claude);
  });

  const docker = { kind: 'docker' as const } as NonNullable<
    Parameters<typeof claudeArgvOptions>[0]['runner']
  >;
  const cases = [
    { name: 'implementerer (acceptEdits + verktøylister)', role: 'implement' as const },
    { name: 'planlegger med plan-skjema', role: 'plan' as const, jsonSchema: PLAN_JSON_SCHEMA },
    {
      name: 'gjennomgang med review-skjema',
      role: 'review' as const,
      jsonSchema: REVIEW_JSON_SCHEMA,
    },
  ];

  it.each(cases)('orkestratorens argv tolkes, prompt på stdin: $name', async (c) => {
    hitCount = 0;
    bodies = [];
    const marker = `kontrakttest-${c.role}-${Date.now()}`;
    const argv = buildClaudeArgv(
      { claudeBin, claudeModel: undefined },
      claudeArgvOptions(
        { role: c.role, runner: docker, ...(c.jsonSchema ? { jsonSchema: c.jsonSchema } : {}) },
        { claudeMaxBudgetUsd: 0.01 }
      )
    );
    expect(argv).not.toContain(marker);
    const res = await probeClaude(argv, home, baseUrl, () => hitCount, marker);
    expect(CLAUDE_PARSE_ERROR.test(res.output), res.output).toBe(false);
    expect(res.reachedApi, res.output).toBe(true);
    // Prompten kom fra stdin, ikke fra argv.
    expect(
      bodies.some((b) => b.includes(marker)),
      bodies.join('\n').slice(0, 2000)
    ).toBe(true);
    if (c.jsonSchema) {
      // claude sender skjemaet uendret som input_schema for verktøyet StructuredOutput.
      const tool = `"name":"StructuredOutput"`;
      const schema = `"input_schema":${JSON.stringify(c.jsonSchema)}`;
      expect(
        bodies.some((b) => b.includes(tool) && b.includes(schema)),
        bodies.join('\n').slice(0, 2000)
      ).toBe(true);
    }
  });

  it('selvsjekk: en ukjent flagg oppdages før noe API-kall', async () => {
    hitCount = 0;
    const res = await probeClaude(
      [claudeBin, '-p', 'x', '--output-format', 'json', '--bogus-flag'],
      home,
      baseUrl,
      () => hitCount
    );
    expect(CLAUDE_PARSE_ERROR.test(res.output), res.output).toBe(true);
    expect(res.reachedApi).toBe(false);
  });
});
