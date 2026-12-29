import { describe, expect, it } from 'vitest';
import {
  agentEnv,
  CONTAINER_AGENT_PASS_ENV,
  containerAgentEnv,
  dockerCliEnv,
  missingAgentCredential,
  verifyEnv,
} from '../../src/sandbox/env.js';

const SECRETS = {
  GITHUB_TOKEN: 'x',
  GH_TOKEN: 'x',
  GITHUB_APP_TOKEN: 'x',
  GEMINI_API_KEY: 'x',
  NPM_TOKEN: 'x',
  SSH_AUTH_SOCK: '/tmp/agent',
  GIT_DIR: '/annet',
  GIT_CONFIG_PARAMETERS: "'core.hookspath'='/tmp'",
  AWS_ACCESS_KEY_ID: 'x',
  AWS_SECRET_ACCESS_KEY: 'x',
  DATABASE_URL: 'x',
  FOO_API_KEY: 'x',
  STRIPE_SECRET_KEY: 'x',
};

describe('agentEnv (allowlist)', () => {
  it('slipper bare gjennom navngitte variabler og leverandørprefikser', () => {
    const env = agentEnv({
      ...SECRETS,
      PATH: '/usr/bin',
      HOME: '/home/u',
      LANG: 'nb_NO.UTF-8',
      LC_ALL: 'C',
      HTTPS_PROXY: 'http://proxy:3128',
      ANTHROPIC_API_KEY: 'behold',
      CLAUDE_CODE_OAUTH_TOKEN: 'behold',
      OPENAI_API_KEY: 'behold',
      CODEX_HOME: '/home/u/.codex',
    });
    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/u',
      LANG: 'nb_NO.UTF-8',
      LC_ALL: 'C',
      HTTPS_PROXY: 'http://proxy:3128',
      ANTHROPIC_API_KEY: 'behold',
      CLAUDE_CODE_OAUTH_TOKEN: 'behold',
      OPENAI_API_KEY: 'behold',
      CODEX_HOME: '/home/u/.codex',
    });
  });
});

describe('verifyEnv (allowlist)', () => {
  it('setter HOME til orkestratorens katalog og CI=1, uten leverandørnøkler', () => {
    const env = verifyEnv('/tmp/tom-home', {
      ...SECRETS,
      PATH: '/usr/bin',
      HOME: '/home/u',
      LANG: 'C.UTF-8',
      ANTHROPIC_API_KEY: 'x',
      OPENAI_API_KEY: 'x',
    });
    expect(env).toEqual({ PATH: '/usr/bin', LANG: 'C.UTF-8', HOME: '/tmp/tom-home', CI: '1' });
  });
});

describe('dockerCliEnv', () => {
  it('gir docker-CLI-en daemon-variabler og bare de navngitte verdiene', () => {
    const env = dockerCliEnv(['ANTHROPIC_API_KEY'], {
      ...SECRETS,
      PATH: '/usr/bin',
      HOME: '/home/u',
      DOCKER_HOST: 'unix:///run/docker.sock',
      ANTHROPIC_API_KEY: 'k',
      OPENAI_API_KEY: 'ikke-bedt-om',
    });
    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/u',
      DOCKER_HOST: 'unix:///run/docker.sock',
      ANTHROPIC_API_KEY: 'k',
    });
  });
});

describe('containerAgentEnv', () => {
  it('gir Codex OPENAI_API_KEY som CODEX_API_KEY, som er den eneste CLI-en logger inn med', () => {
    const base = { OPENAI_API_KEY: 'o' };
    expect(containerAgentEnv(base)).toEqual({ OPENAI_API_KEY: 'o', CODEX_API_KEY: 'o' });
    expect(base).toEqual({ OPENAI_API_KEY: 'o' });
    expect(containerAgentEnv({ OPENAI_API_KEY: 'o', CODEX_API_KEY: ' ' }).CODEX_API_KEY).toBe('o');
  });

  it('lar en egen CODEX_API_KEY stå, og finner ikke på en nøkkel', () => {
    const own = { OPENAI_API_KEY: 'o', CODEX_API_KEY: 'c' };
    expect(containerAgentEnv(own)).toEqual(own);
    expect(containerAgentEnv({ OPENAI_API_KEY: ' ' })).not.toHaveProperty('CODEX_API_KEY');
  });

  it('gjelder ikke på verten, der nøkkelen ville overstyrt innloggingen i ~/.codex', () => {
    expect(agentEnv({ OPENAI_API_KEY: 'o' })).not.toHaveProperty('CODEX_API_KEY');
  });
});

describe('missingAgentCredential', () => {
  it('sier hvilke variabler som mangler, og at innloggingen på verten ikke når sandboxen', () => {
    expect(missingAgentCredential('claude', { OPENAI_API_KEY: 'x' })).toMatch(
      /ANTHROPIC_API_KEY eller ANTHROPIC_AUTH_TOKEN eller CLAUDE_CODE_OAUTH_TOKEN/
    );
    expect(missingAgentCredential('codex', { ANTHROPIC_API_KEY: 'x' })).toMatch(
      /CODEX_API_KEY eller OPENAI_API_KEY.*verten når ikke sandboxen/
    );
  });

  it('en tom variabel er ingen nøkkel', () => {
    expect(missingAgentCredential('codex', { OPENAI_API_KEY: ' ' })).not.toBeNull();
  });

  it('leverandørens egen adresse er ingen innlogging, men en gateway kan være det', () => {
    const claude = (url: string) => missingAgentCredential('claude', { ANTHROPIC_BASE_URL: url });
    const codex = (url: string) => missingAgentCredential('codex', { OPENAI_BASE_URL: url });
    expect(claude('https://api.anthropic.com')).toMatch(/Ingen nøkkel for claude/);
    expect(codex('https://api.openai.com/v1')).toMatch(/Ingen nøkkel for codex/);
    expect(claude('https://gateway.example.com')).toBeNull();
    expect(codex('https://gateway.example.com/v1')).toBeNull();
  });

  it.each([
    ['claude', 'ANTHROPIC_API_KEY'],
    ['claude', 'ANTHROPIC_AUTH_TOKEN'],
    ['claude', 'CLAUDE_CODE_OAUTH_TOKEN'],
    ['claude', 'ANTHROPIC_BASE_URL'],
    ['codex', 'CODEX_API_KEY'],
    ['codex', 'OPENAI_API_KEY'],
    ['codex', 'OPENAI_BASE_URL'],
  ] as const)('%s kan logge inn med %s, og variabelen når containeren', (cli, name) => {
    expect(missingAgentCredential(cli, { [name]: 'x' })).toBeNull();
    expect(CONTAINER_AGENT_PASS_ENV).toContain(name);
  });
});
