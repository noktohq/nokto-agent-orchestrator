#!/usr/bin/env node
/**
 * Falsk claude- og codex-CLI for CLI-, MCP- og ende-til-ende-testene (P1-5). Ingen nett,
 * ingen modell. Svarer med samme format som de ekte CLI-ene, slik adapterne i
 * src/providers/ tolker dem, og logger hvert kall som én JSON-linje.
 *
 *   node fake-agent.mjs <claude|codex> <scenario.json> <argv til CLI-en …>   < prompt på stdin
 *
 * Scenariofilen (skrevet av testen, kan endres mellom kjøringer):
 *
 *   {
 *     "log": "/abs/calls.jsonl",
 *     "versions": { "claude": "2.x (Claude Code)", "codex": "codex-cli 0.x" },
 *     "responses": {
 *       "claude:plan":     { "structured": { … } },
 *       "claude:validate": { "structured": { … } },
 *       "claude:review":   { "structured": { … } },
 *       "codex:implement": { "files": { "notes/a.md": "…" }, "message": "…" },
 *       "codex:review":    [ { … første kall … }, { … andre kall … } ]
 *     }
 *   }
 *
 * Rollen leses av argv: skrivende modus (claude --permission-mode acceptEdits, codex -s
 * workspace-write) er "implement". Ellers avgjør JSON-skjemaets påkrevde felt rollen: steps
 * gir "plan", reasons "validate", findings "review" ("secondary_review" når prompten er den
 * sekundære kontrollen og scenariet har en egen nøkkel for den). En liste svarer i
 * rekkefølge; det siste svaret gjentas.
 *
 * Felt i et svar: structured, message, files (relativ sti → innhold, i arbeidskatalogen),
 * exitCode, stderr, isError (claude), costUsd (claude), sleepMs.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const [provider, scenarioPath, ...args] = process.argv.slice(2);
if ((provider !== 'claude' && provider !== 'codex') || !scenarioPath) {
  process.stderr.write('bruk: fake-agent.mjs <claude|codex> <scenario.json> …\n');
  process.exit(2);
}
const scenario = JSON.parse(readFileSync(scenarioPath, 'utf8'));

function flag(name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

if (args.length === 1 && args[0] === '--version') {
  process.stdout.write(`${scenario.versions?.[provider] ?? '0.0.0'}\n`);
  process.exit(0);
}

const stdin = await new Promise((done) => {
  const chunks = [];
  process.stdin.on('data', (c) => chunks.push(c));
  process.stdin.on('end', () => done(Buffer.concat(chunks).toString('utf8')));
  process.stdin.on('error', () => done(''));
});

const writes =
  provider === 'claude'
    ? flag('--permission-mode') === 'acceptEdits'
    : flag('-s') === 'workspace-write';
let schema;
if (provider === 'claude' && flag('--json-schema') !== undefined) {
  schema = JSON.parse(flag('--json-schema'));
} else if (provider === 'codex' && flag('--output-schema') !== undefined) {
  schema = JSON.parse(readFileSync(flag('--output-schema'), 'utf8'));
}
const required = Array.isArray(schema?.required) ? schema.required : [];
let role = 'text';
if (writes) role = 'implement';
else if (required.includes('steps')) role = 'plan';
else if (required.includes('reasons')) role = 'validate';
else if (required.includes('findings')) role = 'review';

let key = `${provider}:${role}`;
if (
  role === 'review' &&
  stdin.includes('sekundær') &&
  scenario.responses?.[`${provider}:secondary_review`]
) {
  key = `${provider}:secondary_review`;
}

// Teller per nøkkel, så en liste av svar gis i rekkefølge på tvers av prosesser.
const countsPath = `${scenarioPath}.counts.json`;
const counts = existsSync(countsPath) ? JSON.parse(readFileSync(countsPath, 'utf8')) : {};
const n = counts[key] ?? 0;
counts[key] = n + 1;
writeFileSync(countsPath, JSON.stringify(counts));

const cwd = provider === 'codex' ? (flag('-C') ?? process.cwd()) : process.cwd();
if (scenario.log) {
  appendFileSync(
    scenario.log,
    `${JSON.stringify({ provider, role, key, call: n + 1, args, cwd, stdinBytes: Buffer.byteLength(stdin) })}\n`
  );
}

const entry = scenario.responses?.[key];
const response = Array.isArray(entry) ? entry[Math.min(n, entry.length - 1)] : entry;
if (response === undefined) {
  process.stderr.write(`fake-agent: ingen respons for ${key}\n`);
  process.exit(1);
}

if (response.sleepMs) await new Promise((r) => setTimeout(r, response.sleepMs));

for (const [rel, content] of Object.entries(response.files ?? {})) {
  const full = resolve(cwd, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

const text =
  response.message ??
  (response.structured !== undefined ? JSON.stringify(response.structured) : 'ferdig');

if (provider === 'claude') {
  const cost = response.costUsd ?? 0.01;
  process.stdout.write(
    JSON.stringify({
      type: 'result',
      subtype: response.isError ? 'error_during_execution' : 'success',
      is_error: response.isError === true,
      result: text,
      ...(response.structured !== undefined ? { structured_output: response.structured } : {}),
      total_cost_usd: cost,
      usage: { input_tokens: 100, output_tokens: 20 },
      modelUsage: { 'fake-claude-model': { costUSD: cost } },
      ...(response.isError ? { errors: [response.stderr ?? 'falsk feil'] } : {}),
    })
  );
} else {
  const out = flag('-o');
  if (out !== undefined) writeFileSync(out, text, 'utf8');
  process.stdout.write(
    `${JSON.stringify({ type: 'thread.started', thread_id: 'fake' })}\n` +
      `${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 90, cached_input_tokens: 0, output_tokens: 15 } })}\n`
  );
}
if (response.stderr && !response.isError) process.stderr.write(`${response.stderr}\n`);
process.exit(response.exitCode ?? 0);
