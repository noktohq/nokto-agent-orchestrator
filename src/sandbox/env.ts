/**
 * Miljøvariabler for prosesser orkestratoren starter for agenter og verifisering.
 *
 * Allowlist, ikke denylist: bare navngitte variabler slipper gjennom. Alt annet i
 * orkestratorens miljø (`AWS_*`, `DATABASE_URL`, `*_TOKEN`, `*_API_KEY` for andre tjenester,
 * `GIT_*`, `SSH_AUTH_SOCK`) når aldri agenten eller kommandoene den kan ha skrevet.
 */

/** Variabler en agent-CLI trenger for å starte, finne innlogging og nå API-et via proxy. */
const AGENT_ENV_NAMES = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'TERM',
  'TZ',
  'TMPDIR',
  'NO_COLOR',
  'FORCE_COLOR',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'https_proxy',
  'http_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'NODE_USE_ENV_PROXY',
]);

/**
 * Leverandørenes egne variabler (nøkler, base-URL, konfigkatalog). `GEMINI_*` er ikke med:
 * Gemini kalles fra orkestratorprosessen, ikke fra en agent.
 */
const AGENT_ENV_PREFIXES = ['LC_', 'CLAUDE_', 'ANTHROPIC_', 'OPENAI_', 'CODEX_'];

/** Variabler verifiseringskommandoene får, i tillegg til HOME og CI. */
const VERIFY_ENV_NAMES = new Set([
  'PATH',
  'LANG',
  'TERM',
  'TZ',
  'TMPDIR',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'https_proxy',
  'http_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
]);

const VERIFY_ENV_PREFIXES = ['LC_'];

function pick(
  base: NodeJS.ProcessEnv,
  names: ReadonlySet<string>,
  prefixes: readonly string[]
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if (names.has(k) || prefixes.some((p) => k.startsWith(p))) env[k] = v;
  }
  return env;
}

/**
 * Miljø for en agent-CLI (implementerer, planlegger, gjennomgang) som kjører på verten.
 * HOME beholdes, så CLI-en finner sin innlogging. Det betyr også at agenten kan lese
 * alt under HOME: på verten er dette ikke en sandbox (se SECURITY.md).
 */
export function agentEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return pick(base, AGENT_ENV_NAMES, AGENT_ENV_PREFIXES);
}

/**
 * Miljø for verifiseringskommandoer på verten. HOME peker til en tom katalog
 * orkestratoren eier, så `~/.npmrc`, `~/.config/gh` og lignende ikke leses.
 */
export function verifyEnv(home: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...pick(base, VERIFY_ENV_NAMES, VERIFY_ENV_PREFIXES), HOME: home, CI: '1' };
}

/**
 * Navn på leverandørnøkler og -innstillinger som sendes inn i agent-containeren. Verdiene
 * går via docker-CLI-ens miljø (`-e NAVN`), aldri i argv.
 */
export const CONTAINER_AGENT_PASS_ENV: readonly string[] = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'CODEX_API_KEY',
];

/**
 * Miljøet agent-containeren får leverandørvariablene fra. Codex CLI logger ikke inn med
 * `OPENAI_API_KEY`, bare med `CODEX_API_KEY`, så den siste fylles fra den første når den mangler.
 * Gjelder bare containeren, der HOME er tom: på verten ville nøkkelen overstyrt innloggingen
 * brukeren har i `~/.codex`.
 */
export function containerAgentEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const openaiKey = base.OPENAI_API_KEY ?? '';
  if ((base.CODEX_API_KEY ?? '').trim() !== '' || openaiKey.trim() === '') return base;
  return { ...base, CODEX_API_KEY: openaiKey };
}

/** Variablene en agent-CLI kan autentisere seg med i containeren, der HOME er tom. */
const AGENT_CREDENTIAL_ENV = {
  claude: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'],
  codex: ['CODEX_API_KEY', 'OPENAI_API_KEY'],
} as const;

/**
 * En egen base-URL kan peke på en gateway som selv legger på nøkkelen. Leverandørens egen adresse
 * gjør ikke det, så den regnes ikke som innlogging.
 */
const AGENT_BASE_URL_ENV = {
  claude: { name: 'ANTHROPIC_BASE_URL', officialHost: 'api.anthropic.com' },
  codex: { name: 'OPENAI_BASE_URL', officialHost: 'api.openai.com' },
} as const;

/**
 * Hvorfor en agent-CLI ikke kan logge inn i containeren, eller null. Uten nøkkel feiler hvert
 * kall, og for implementerer og sekundær kontroll skjer det først etter betalte steg. Sier
 * ingenting om nøkkelen er gyldig, og gjengir aldri verdien.
 */
export function missingAgentCredential(
  cli: keyof typeof AGENT_CREDENTIAL_ENV,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const isSet = (name: string): boolean => (env[name] ?? '').trim() !== '';
  const names = AGENT_CREDENTIAL_ENV[cli];
  const baseUrl = AGENT_BASE_URL_ENV[cli];
  const viaGateway =
    isSet(baseUrl.name) && hostOf((env[baseUrl.name] ?? '').trim()) !== baseUrl.officialHost;
  if (names.some(isSet) || viaGateway) return null;
  return `Ingen nøkkel for ${cli} i miljøet (${names.join(' eller ')}). Innloggingen på verten når ikke sandboxen.`;
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/** Variabler docker-CLI-en selv trenger for å finne daemonen. */
const DOCKER_CLI_ENV_NAMES = new Set(['PATH', 'HOME', 'XDG_RUNTIME_DIR']);
const DOCKER_CLI_ENV_PREFIXES = ['DOCKER_'];

/**
 * Miljø for docker-CLI-en: det den trenger for å nå daemonen, pluss verdiene til
 * `passEnv` (som containeren får via `-e NAVN`).
 */
export function dockerCliEnv(
  passEnv: readonly string[],
  base: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const env = pick(base, DOCKER_CLI_ENV_NAMES, DOCKER_CLI_ENV_PREFIXES);
  for (const name of passEnv) {
    const v = base[name];
    if (v !== undefined) env[name] = v;
  }
  return env;
}
