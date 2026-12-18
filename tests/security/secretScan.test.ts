import { describe, expect, it } from 'vitest';
import { containsSecret, redact, scanForSecrets } from '../../src/security/secretScan.js';

describe('scanForSecrets / redact', () => {
  it('finner GitHub-tokens', () => {
    const hits = scanForSecrets('token: ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    expect(hits.some((h) => h.patternName === 'github-token')).toBe(true);
  });

  it('finner OpenAI- og Anthropic-nøkler', () => {
    expect(
      scanForSecrets('sk-proj-' + 'a'.repeat(24)).some((h) => h.patternName === 'openai-key')
    ).toBe(true);
    expect(
      scanForSecrets('sk-ant-' + 'b'.repeat(24)).some((h) => h.patternName === 'anthropic-key')
    ).toBe(true);
  });

  it('finner Google API-nøkler (Gemini)', () => {
    const hits = scanForSecrets('AIza' + 'C'.repeat(35));
    expect(hits.some((h) => h.patternName === 'google-api-key')).toBe(true);
  });

  it('finner generisk tildelt hemmelighet', () => {
    const hits = scanForSecrets('STRIPE_SECRET_KEY=' + 'q7Vb2Lx9Kd4Rt8Wm3Np6');
    expect(hits.some((h) => h.patternName === 'generic-assigned-secret')).toBe(true);
  });

  it('generisk tildeling: referanser og konstanter uten siffer er ikke hemmeligheter', () => {
    for (const text of [
      'const GEMINI_API_KEY = process.env.GEMINI_API_KEY;',
      'export const AST_TOKEN_TYPES = exports.AST_NODE_TYPES;',
      "const RELATED_TASK_META_KEY = 'io.modelcontextprotocol/related-task';",
      'API_KEY=${API_KEY_FROM_VAULT}',
    ]) {
      expect(scanForSecrets(text), text).toEqual([]);
    }
  });

  it('finner ingenting i vanlig, uskyldig tekst', () => {
    expect(
      scanForSecrets('Dette er en helt vanlig commit-melding om en feilrettelse.')
    ).toHaveLength(0);
    expect(containsSecret('README.md oppdatert med ny seksjon.')).toBe(false);
  });

  it('redigerer hemmeligheter uten å beholde full verdi', () => {
    const original = 'GITHUB_TOKEN=ghp_' + 'z'.repeat(36);
    const redacted = redact(original);
    expect(redacted).not.toContain('z'.repeat(36));
    expect(redacted).toContain('[REDACTED]');
  });

  it('containsSecret er true når scanForSecrets finner treff', () => {
    expect(containsSecret('AKIA' + 'A'.repeat(16))).toBe(true);
  });
});

describe('S6 / P0-5: probe-eksemplene fra revisjonen (11/11)', () => {
  // Bygget med konkatenering, så kildefilen selv ikke ser ut som en hemmelighet.
  const samples: Record<string, [string, string]> = {
    anthropic: ['anthropic-key', 'sk-ant-' + 'api03-abcdefghijklmnopqrstuvwxyz0123456789'],
    upper_assign: ['generic-assigned-secret', 'API_KEY=' + 'Zx8f3kLq9Pw2Rt7Yb4Nc6Vm1'],
    stripe_live: ['stripe-key', 'const k = "sk_live_' + '51H8abcdefghijklmnopqrstuvwxYZ0123";'],
    lowercase_assign: ['generic-keyed-secret', 'api_key = "' + 'Zx8f3kLq9Pw2Rt7Yb4Nc6Vm1"'],
    camel_assign: ['generic-keyed-secret', 'const apiKey = "' + 'Zx8f3kLq9Pw2Rt7Yb4Nc6Vm1";'],
    postgres_url: [
      'url-credentials',
      'DATABASE_URL=postgres://admin:' + 'S3cr3tPassw0rd@db.example.com:5432/prod',
    ],
    npm_token: ['npm-token', 'npm_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'],
    gitlab_pat: ['gitlab-token', 'glpat-' + 'xxxxxxxxxxxxxxxxxxxx'],
    jwt: [
      'jwt',
      'eyJhbGciOiJIUzI1NiJ9.' +
        'eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    ],
    aws_secret: [
      'aws-secret-access-key',
      'aws_secret_access_key = ' + 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    ],
    github_pat_fine: [
      'github-fine-grained-pat',
      'github_pat_' + '11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ',
    ],
  };

  // En del av hver hemmelighet som ikke skal finnes etter redigering.
  const tails: Record<string, string> = {
    anthropic: 'uvwxyz0123456789',
    upper_assign: 'Rt7Yb4Nc6Vm1',
    stripe_live: 'wxYZ0123',
    lowercase_assign: 'Rt7Yb4Nc6Vm1',
    camel_assign: 'Rt7Yb4Nc6Vm1',
    postgres_url: 'Passw0rd',
    npm_token: 'N4o5P6q7R8',
    gitlab_pat: 'xxxxxxxxxxxx',
    jwt: 'P0THsR8U',
    aws_secret: 'EXAMPLEKEY',
    github_pat_fine: 'ABCDEFGHIJ',
  };

  for (const [name, [pattern, sample]] of Object.entries(samples)) {
    it(`fanger ${name} (${pattern}) og redigerer verdien`, () => {
      expect(scanForSecrets(sample).map((m) => m.patternName)).toContain(pattern);
      const redacted = redact(sample);
      expect(redacted).toContain('[REDACTED]');
      expect(redacted).not.toContain(tails[name]);
    });
  }
});

describe('P0-5: flere formater og falske treff', () => {
  it('fanger privatnøkkel også uten END-linje og i JSON', () => {
    const body = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7' + 'a'.repeat(40);
    expect(containsSecret('-----BEGIN ' + 'PRIVATE KEY-----\n' + body)).toBe(true);
    expect(containsSecret('"private_key": "-----BEGIN ' + 'RSA PRIVATE KEY-----\\n' + body)).toBe(
      true
    );
  });

  it('kode som bare nevner PEM-overskriften, er ikke en hemmelighet', () => {
    expect(containsSecret("if (pem.startsWith('-----BEGIN PRIVATE KEY-----')) {")).toBe(false);
  });

  it('fanger kommentarer som skrur av hemmelighetsskannere', () => {
    expect(containsSecret('const x = 1; // gitleaks' + ':allow')).toBe(true);
    expect(containsSecret('k = "v"  # pragma: allowlist' + ' secret')).toBe(true);
  });

  it('URL-er med malverdier eller standardpassord er ikke hemmeligheter', () => {
    for (const text of [
      'postgres://user:${PGPASSWORD}@localhost/db',
      'postgres://postgres:postgres@localhost:5432/db',
      'https://user:pass@example.com',
      'https://github.com/noktohq/nokto-agent-orchestrator.git',
    ]) {
      expect(scanForSecrets(text), text).toEqual([]);
    }
  });

  it('tildelinger i kode uten tilfeldig verdi er ikke hemmeligheter', () => {
    for (const text of [
      'const apiKey = process.env.API_KEY;',
      'const tokenizerPath = "src/tokenizer/model.json";',
      'const i18nKey = "settings.account.deleteConfirmation";',
      'const cacheKey = "user-profile-v2-cache";',
      'password: "${DB_PASSWORD}"',
      'secretName: "prod/db/password"',
      'tokenEndpoint: "https://oauth2.googleapis.com/token"',
      'const task-output-handler = 1',
    ]) {
      expect(scanForSecrets(text), text).toEqual([]);
    }
  });
});
