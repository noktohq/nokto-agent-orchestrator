import { runCommand } from './exec.js';
import { extractVersion, TESTED_CLI_VERSIONS } from './cliVersions.js';
import type { DoctorReport } from '../types.js';
import type { OrchestratorConfig } from '../config.js';

/**
 * Sammenligner installert CLI-versjon med versjonen argv er kontrakttestet mot. Et avvik
 * blokkerer ikke, men står i detail: argumentformatet kan ha endret seg (slik `-a` gjorde i Codex).
 */
function versionCheck(
  cli: keyof typeof TESTED_CLI_VERSIONS,
  rawVersion: string | null
): { testedVersion: string; versionTested: boolean; note: string } {
  const tested = TESTED_CLI_VERSIONS[cli];
  const installed = extractVersion(rawVersion);
  const versionTested = installed === tested;
  const note = versionTested
    ? `versjon ${tested} er kontrakttestet`
    : `ADVARSEL: versjon ${installed ?? 'ukjent'} er ikke kontrakttestet (testet: ${tested}) — kjør NOKTO_CLI_CONTRACT=1 pnpm exec vitest run tests/contract`;
  return { testedVersion: tested, versionTested, note };
}

async function probeVersion(
  bin: string,
  args: string[],
  cwd: string
): Promise<{ available: boolean; version: string | null; detail: string }> {
  try {
    const res = await runCommand([bin, ...args], {
      cwd,
      repoRoot: cwd,
      timeoutMs: 15_000,
      readOnly: true,
      skipAllowlist: true,
    });
    if (res.ok) {
      return { available: true, version: res.stdout.trim().split('\n')[0] ?? null, detail: 'ok' };
    }
    return {
      available: false,
      version: null,
      detail: `exit ${res.exitCode ?? 'n/a'}: ${res.stderr.trim().slice(0, 200)}`,
    };
  } catch (err) {
    return {
      available: false,
      version: null,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Sjekker faktisk tilgjengelighet av alle leverandører. Gjetter aldri —
 * kjører den ekte `--version`/`--help`-kommandoen (eller, for API-baserte
 * leverandører som Gemini, sjekker at nøkkelen faktisk er satt) og
 * rapporterer nøyaktig hva som ble funnet. En leverandør som mangler
 * rapporteres som available: false, aldri simulert som tilgjengelig.
 */
export async function runDoctor(config: OrchestratorConfig): Promise<DoctorReport[]> {
  const reports: DoctorReport[] = [];

  const claude = await probeVersion(config.claudeBin, ['--version'], config.repoRoot);
  const claudeVersion = versionCheck('claude', claude.version);
  reports.push({
    provider: 'claude',
    available: claude.available,
    version: claude.version,
    detail: claude.available
      ? `${config.claudeBin} funnet — bruker ${config.claudeModel ?? 'leverandørens standardmodell'}; ${claudeVersion.note}`
      : `${config.claudeBin} ikke tilgjengelig: ${claude.detail}`,
    testedVersion: claudeVersion.testedVersion,
    versionTested: claude.available && claudeVersion.versionTested,
  });

  const codex = await probeVersion(config.codexBin, ['--version'], config.repoRoot);
  const codexVersion = versionCheck('codex', codex.version);
  reports.push({
    provider: 'codex',
    available: codex.available,
    version: codex.version,
    detail: codex.available
      ? `${config.codexBin} funnet — sandbox=${config.codexSandbox}; ${codexVersion.note}`
      : `${config.codexBin} ikke tilgjengelig: ${codex.detail}. Implementeringsoppgaver kan ikke rutes til Codex før CLI-en er installert.`,
    testedVersion: codexVersion.testedVersion,
    versionTested: codex.available && codexVersion.versionTested,
  });

  // Gemini er API-basert (ingen CLI å probe): tilgjengelighet = GEMINI_API_KEY
  // er satt. Nøkkelverdien rapporteres aldri, og gyldigheten antas ikke — den
  // verifiseres først ved et faktisk kall (runGemini feiler da synlig).
  const geminiAvailable = config.geminiApiKey !== undefined;
  reports.push({
    provider: 'gemini',
    available: geminiAvailable,
    version: null,
    detail: geminiAvailable
      ? `GEMINI_API_KEY er satt — bruker modell ${config.geminiModel} via @google/genai. Nøkkelens gyldighet verifiseres først ved faktisk kall.`
      : 'GEMINI_API_KEY er ikke satt. Gemini kan ikke brukes til kodegjennomgang/sekundær kontroll før nøkkelen finnes i miljøet.',
  });

  // F4: orkestratoren bruker bare REST-API-et med GITHUB_TOKEN (github.ts). gh CLI
  // rapporteres som informasjon, men gjør ikke GitHub tilgjengelig.
  const gh = await probeVersion('gh', ['--version'], config.repoRoot);
  const githubAvailable = config.githubToken !== undefined;
  const ghNote = gh.available
    ? `gh CLI funnet (${gh.version ?? 'ukjent versjon'}), men brukes ikke av orkestratoren.`
    : 'gh CLI ikke funnet; den brukes ikke av orkestratoren.';
  reports.push({
    provider: 'github',
    available: githubAvailable,
    version: gh.version,
    detail: githubAvailable
      ? `GITHUB_TOKEN er satt — bruker GitHub REST API (${config.githubApiBase}). Tokenets rettigheter verifiseres først ved faktisk kall. ${ghNote}`
      : `GITHUB_TOKEN er ikke satt. Sjekken av basegrenen og opprettelse av pull request krever den. ${ghNote}`,
  });

  return reports;
}
