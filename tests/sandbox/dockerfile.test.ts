import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TESTED_CLI_VERSIONS } from '../../src/providers/cliVersions.js';

const dockerfile = readFileSync(
  resolve(import.meta.dirname, '..', '..', 'sandbox', 'Dockerfile'),
  'utf8'
);
const packageJson = JSON.parse(
  readFileSync(resolve(import.meta.dirname, '..', '..', 'package.json'), 'utf8')
) as { packageManager: string };

function arg(name: string): string | undefined {
  return new RegExp(`^ARG ${name}=(\\S+)$`, 'm').exec(dockerfile)?.[1];
}

describe('sandbox/Dockerfile', () => {
  it('installerer de kontrakttestede CLI-versjonene', () => {
    expect(arg('CLAUDE_CODE_VERSION')).toBe(TESTED_CLI_VERSIONS.claude);
    expect(arg('CODEX_VERSION')).toBe(TESTED_CLI_VERSIONS.codex);
  });

  it('bruker samme pnpm-versjon som repoet', () => {
    expect(`pnpm@${arg('PNPM_VERSION') ?? ''}`).toBe(packageJson.packageManager);
  });

  it('bygger på Node 22 og kjører ikke som root som standard', () => {
    expect(arg('BASE_IMAGE')).toMatch(/^node:22-/);
    expect(dockerfile).toMatch(/^USER node$/m);
  });
});
