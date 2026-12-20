import type { OrchestratorConfig } from '../../src/config.js';

/** Konfig for enhetstester. Ingen ekte nøkler, ingen nett. */
export function fakeConfig(overrides: Partial<OrchestratorConfig> = {}): OrchestratorConfig {
  return {
    repoRoot: '/repo',
    stateDir: '/repo/.state',
    auditDir: '/repo/audit',
    worktreeDir: '/repo/.worktrees',
    claudeBin: 'claude',
    claudeModel: undefined,
    claudeMaxBudgetUsd: undefined,
    claudeTimeoutSec: 900,
    codexBin: 'codex',
    codexModel: undefined,
    codexSandbox: 'workspace-write',
    codexTimeoutSec: 1800,
    geminiApiKey: undefined,
    geminiModel: 'gemini-test-model',
    geminiTimeoutSec: 600,
    githubToken: undefined,
    githubApiBase: 'https://api.github.com',
    githubOwner: undefined,
    githubRepo: undefined,
    ...overrides,
  };
}
