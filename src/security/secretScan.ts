/**
 * Hemmelighetsdeteksjon og -redigering.
 *
 * Brukes tre steder:
 *  1. Før noe skrives til auditloggen eller stdout — redact() fjerner
 *     verdien og beholder kun et kort prefiks (aldri full verdi).
 *  2. Før data forlater maskinen — scanForSecrets() kjøres mot hver commit (patch,
 *     commit-melding, forfatter) før diffen sendes til gjennomgang og før push, og mot
 *     PR-tittel og -tekst før PR-en opprettes (se orchestrator/secretGate.ts).
 *  3. Mot planen i den statiske planvalideringen.
 *
 * Mønstrene dekker kjente tokenformater (prefiks), privatnøkler, legitimasjon i URL-er og
 * tildelinger der navnet sier at verdien er en hemmelighet. Tildelingsmønstrene har krav
 * til verdien (siffer og entropi) for å unngå treff på vanlige strenger.
 */

interface SecretPattern {
  name: string;
  pattern: RegExp;
  /** Capture-gruppen som er selve hemmeligheten. Utelatt = hele treffet. */
  group?: number;
  /** Ekstra krav til verdien, for mønstre som ellers gir mange falske treff. */
  accept?: (value: string) => boolean;
}

/** Shannon-entropi i bit per tegn. */
export function shannonEntropy(value: string): number {
  if (value === '') return 0;
  const counts = new Map<string, number>();
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let entropy = 0;
  for (const n of counts.values()) {
    const p = n / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/** Malverdier og miljøvariabel-referanser er ikke hemmeligheter. */
function isPlaceholder(value: string): boolean {
  return (
    value.includes('${') ||
    value.includes('{{') ||
    value.startsWith('$') ||
    /^<[^>]*>$/.test(value) ||
    /^%[^%]+%$/.test(value) ||
    /^(?:\*+|x+|\.{3,})$/i.test(value) ||
    /^(?:password|passwd|pass|secret|changeme|example|test|postgres|root|admin|user|guest)$/i.test(
      value
    )
  );
}

/** `exports.FOO`, `process.env.API_KEY` o.l.: en referanse, ikke en verdi. */
function isMemberExpression(value: string): boolean {
  return /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(value);
}

/** Verdien i en miljøvariabel-tildeling: ikke en mal eller referanse, og minst ett siffer. */
function looksLikeEnvSecret(value: string): boolean {
  return !isPlaceholder(value) && !isMemberExpression(value) && /[0-9]/.test(value);
}

/** Verdien i en tildeling i kode ser tilfeldig ut: minst ett siffer og høy entropi. */
function looksRandom(value: string): boolean {
  return !isPlaceholder(value) && /[0-9]/.test(value) && shannonEntropy(value) >= 3.5;
}

/** Navn som sier at verdien er en hemmelighet. Matches i slutten av navnet. */
const SECRET_NAME =
  '(?:(?:api|access|secret|private|client|auth|signing|encryption|master|license|app)[_-]?key|secret|token|password|passwd|pwd|credentials?)';

const SECRET_PATTERNS: readonly SecretPattern[] = [
  { name: 'github-token', pattern: /gh[pousr]_[A-Za-z0-9]{20,}/g },
  { name: 'github-fine-grained-pat', pattern: /github_pat_[A-Za-z0-9_]{40,}/g },
  { name: 'gitlab-token', pattern: /gl(?:pat|dt|rt|ptt|cbt|ft|imt|oas|soat)-[0-9A-Za-z_-]{20,}/g },
  { name: 'npm-token', pattern: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { name: 'shopify-token', pattern: /shp(?:at|ca|ss|pa)_[A-Za-z0-9]{20,}/g },
  { name: 'stripe-key', pattern: /\b(?:sk|rk)_(?:live|test|prod)_[A-Za-z0-9]{10,}/g },
  { name: 'openai-key', pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g },
  { name: 'anthropic-key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { name: 'google-api-key', pattern: /AIza[0-9A-Za-z_-]{35}/g },
  { name: 'aws-access-key-id', pattern: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g },
  {
    name: 'aws-secret-access-key',
    pattern:
      /aws_?secret_?(?:access_?)?key["']?\s*(?:=>|:=|[:=])\s*["'`]?([A-Za-z0-9/+=]{40})(?![A-Za-z0-9/+=])/gi,
    group: 1,
  },
  { name: 'slack-token', pattern: /xox[abeoprs]-[A-Za-z0-9-]{10,}/g },
  {
    name: 'slack-webhook',
    pattern: /https:\/\/hooks\.slack\.com\/(?:services|workflows)\/[A-Za-z0-9/_-]{20,}/g,
  },
  { name: 'sendgrid-key', pattern: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g },
  { name: 'huggingface-token', pattern: /\bhf_[A-Za-z0-9]{30,}/g },
  {
    name: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}/g,
  },
  {
    // Nøkkelmateriale etter BEGIN-linjen, også uten END (avkortet) og i JSON (`\n`).
    // Kode som bare nevner PEM-overskriften, treffer ikke.
    name: 'private-key',
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[A-Za-z0-9+/=\s\\:,-]{64,}/g,
  },
  {
    // scheme://<bruker>:<passord>@<vert>, f.eks. en database-URL med passord.
    name: 'url-credentials',
    pattern:
      /\b[a-z][a-z0-9+.-]{1,30}:\/\/[^\s:/?#@'"`]{1,256}:([^\s:/?#@'"`]{3,256})@[A-Za-z0-9.-]+/gi,
    group: 1,
    accept: (v) => v.length >= 6 && !isPlaceholder(v),
  },
  {
    // Miljøvariabel-stil: API_KEY=verdi (store bokstaver, verdien med eller uten anførselstegn).
    name: 'generic-assigned-secret',
    pattern:
      /\b([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD)[A-Z0-9_]*)\s*[:=]\s*["']?([A-Za-z0-9/+_.=-]{16,})["']?/g,
    group: 2,
    accept: looksLikeEnvSecret,
  },
  {
    // Kode og konfig: apiKey = "…", api_key: '…', "clientSecret": "…" (verdien i anførselstegn).
    name: 'generic-keyed-secret',
    pattern: new RegExp(
      `\\b(?:[A-Za-z][A-Za-z0-9_-]*?)?${SECRET_NAME}["']?\\s*(?:=>|:=|[:=])\\s*["'\`]([^"'\`\\s]{16,})["'\`]`,
      'gi'
    ),
    group: 1,
    accept: looksRandom,
  },
  {
    // Kommentarer som får hemmelighetsskannere til å hoppe over en linje. Agentskrevet
    // kode skal ikke skru av skanningen (bygget opp, så denne filen ikke selv treffer).
    name: 'scanner-suppression',
    pattern: new RegExp(
      ['gitleaks' + ':allow', 'pragma:\\s*allowlist[ -]secret', 'trufflehog' + ':ignore'].join('|'),
      'gi'
    ),
  },
];

export interface SecretMatch {
  patternName: string;
  preview: string;
}

interface RawMatch {
  name: string;
  full: string;
  value: string;
}

function* findSecrets(text: string): Generator<RawMatch> {
  for (const { name, pattern, group, accept } of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(text)) !== null) {
      if (m[0].length === 0) {
        pattern.lastIndex++;
        continue;
      }
      const value = (group !== undefined ? m[group] : undefined) ?? m[0];
      if (accept && !accept(value)) continue;
      yield { name, full: m[0], value };
    }
  }
}

export function scanForSecrets(text: string): SecretMatch[] {
  return [...findSecrets(text)].map((m) => ({
    patternName: m.name,
    preview: prefixOnly(m.value),
  }));
}

export function containsSecret(text: string): boolean {
  return !findSecrets(text).next().done;
}

/** Navnene på mønstrene som traff, uten duplikater. Trygt å logge. */
export function secretPatternNames(matches: readonly SecretMatch[]): string[] {
  return [...new Set(matches.map((m) => m.patternName))].sort();
}

function prefixOnly(value: string): string {
  const prefix = value.slice(0, 8);
  return `${prefix}...`;
}

/** Erstatter alle funnede hemmeligheter med et redigert, ikke-reverserbart merke. */
export function redact(text: string): string {
  let out = text;
  for (const { pattern, group, accept } of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, (full: string, ...rest: unknown[]) => {
      const captured = group !== undefined ? rest[group - 1] : undefined;
      const value = typeof captured === 'string' ? captured : full;
      if (accept && !accept(value)) return full;
      return full.replace(value, `${prefixOnly(value)}[REDACTED]`);
    });
  }
  return out;
}
