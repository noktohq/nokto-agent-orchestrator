import { readFileSync } from 'node:fs';
import { runCommand } from '../providers/exec.js';
import { GIT_SAFETY_ARGS, inspectionGitEnv } from '../security/gitIntegrity.js';

/**
 * Nøkler fra repoets `.git/config` som tas med inn i sandboxen. Alt annet utelates:
 * remotes og deres URL-er (kan inneholde brukernavn og token), `http.*.extraheader`
 * (GitHub Actions legger tokenet der), `credential.*`, `url.*.insteadOf`, `include.*`,
 * `filter.*`, `core.sshCommand`, `core.hooksPath` og `core.fsmonitor`.
 *
 * `extensions.worktreeConfig` utelates med vilje: uten den leser git ikke
 * `config.worktree`, som ellers kunne inneholde de samme nøklene.
 */
const KEPT_KEYS = new Set([
  'core.repositoryformatversion',
  'core.filemode',
  'core.bare',
  'core.ignorecase',
  'core.precomposeunicode',
  'core.symlinks',
  'core.logallrefupdates',
  'extensions.objectformat',
  'extensions.compatobjectformat',
  'extensions.refstorage',
]);

const SAFE_VALUE = /^[A-Za-z0-9._-]{1,64}$/;

export class SandboxGitConfigError extends Error {}

/**
 * Parser `git config --null --list`: "nøkkel\nverdi\0" per oppføring. Nøkkel uten verdi
 * (bare boolsk) står uten linjeskift.
 */
export function parseConfigList(raw: string): Array<{ key: string; value: string }> {
  const out: Array<{ key: string; value: string }> = [];
  for (const entry of raw.split('\0')) {
    if (entry === '') continue;
    const nl = entry.indexOf('\n');
    if (nl === -1) out.push({ key: entry.toLowerCase(), value: 'true' });
    else out.push({ key: entry.slice(0, nl).toLowerCase(), value: entry.slice(nl + 1) });
  }
  return out;
}

/**
 * Bygger en minimal git-konfig fra oppføringene: bare nøklene i KEPT_KEYS, og bare
 * enkle verdier. Siste forekomst vinner, som i git.
 */
export function buildSanitizedConfig(entries: Array<{ key: string; value: string }>): string {
  const kept = new Map<string, string>();
  for (const { key, value } of entries) {
    if (KEPT_KEYS.has(key) && SAFE_VALUE.test(value)) kept.set(key, value);
  }
  const sections = new Map<string, string[]>();
  for (const [key, value] of kept) {
    const dot = key.indexOf('.');
    const section = key.slice(0, dot);
    const name = key.slice(dot + 1);
    const lines = sections.get(section) ?? [];
    lines.push(`\t${name} = ${value}`);
    sections.set(section, lines);
  }
  if (!kept.has('core.repositoryformatversion')) {
    throw new SandboxGitConfigError('Repoets git-konfig mangler core.repositoryformatversion.');
  }
  return [...sections].map(([s, lines]) => `[${s}]\n${lines.join('\n')}\n`).join('');
}

/** Leser `<commonDir>/config` uten includes og returnerer den sanerte konfigen. */
export async function sanitizedGitConfig(commonDir: string): Promise<string> {
  const file = `${commonDir}/config`;
  // Filen må finnes og være lesbar; git config --file gir ellers tom output uten feil.
  readFileSync(file);
  const res = await runCommand(
    ['git', ...GIT_SAFETY_ARGS, 'config', '--file', file, '--no-includes', '--null', '--list'],
    {
      cwd: commonDir,
      repoRoot: commonDir,
      timeoutMs: 15_000,
      skipAllowlist: true,
      env: inspectionGitEnv(),
    }
  );
  if (!res.ok) {
    throw new SandboxGitConfigError(
      `Kunne ikke lese ${file}: ${res.stderr.trim().slice(0, 300) || `exit ${res.exitCode ?? 'n/a'}`}`
    );
  }
  return buildSanitizedConfig(parseConfigList(res.stdout));
}
