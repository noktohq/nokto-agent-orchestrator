import { runClaude } from '../providers/claude.js';
import { runCodex } from '../providers/codex.js';
import type { Runner, RunnerKind } from '../sandbox/runner.js';
import type { OrchestratorConfig } from '../config.js';
import type { ProviderName, TaskContract, TaskPlan } from '../types.js';

export class NoImplementerAvailableError extends Error {}

export interface ImplementationOutcome {
  ok: boolean;
  implementer: ProviderName;
  summary: string;
  stderrTail: string;
}

const BASE_ALLOWED_TOOLS = [
  'Read',
  'Write',
  'Edit',
  'Glob',
  'Grep',
  'Bash(git *)',
  'Bash(pnpm *)',
  'Bash(npm *)',
  'Bash(tsc *)',
];

/**
 * Verktøyene implementereren får. `node` og `python3` er bare med i sandboxen: på verten
 * gir de vilkårlig kode med orkestratorens rettigheter uten noe lag imellom. `pnpm`/`npm`
 * kan fortsatt kjøre scripts på verten; derfor krever vertsmodus `--unsafe-host`.
 */
export function implementerAllowedTools(kind: RunnerKind): string[] {
  return kind === 'docker'
    ? [...BASE_ALLOWED_TOOLS, 'Bash(node *)', 'Bash(python3 *)']
    : [...BASE_ALLOWED_TOOLS];
}

/**
 * Git-operasjoner implementereren aldri får kjøre: push (det gjør orkestratoren etter
 * vaktene), legitimasjon og pakking av repoet (`credential`, `send-pack`, `bundle`), og
 * alt som endrer delt git-tilstand orkestratorens egne git-kall leser (konfig, remotes,
 * refs, replace-objekter). Globale opsjoner (`git -c …`, `git -C …`) er sperret så de ikke
 * kan skjule subkommandoen. I sandboxen er git-katalogen dessuten skrivebeskyttet og uten
 * legitimasjon; på verten er dette eneste lag (se SECURITY.md).
 */
export const IMPLEMENTER_DISALLOWED_TOOLS = [
  'Bash(git push *)',
  'Bash(git push)',
  'Bash(git credential*)',
  'Bash(git send-pack*)',
  'Bash(git bundle*)',
  'Bash(git config *)',
  'Bash(git remote *)',
  'Bash(git update-ref *)',
  'Bash(git replace *)',
  'Bash(git symbolic-ref *)',
  'Bash(git fetch *)',
  'Bash(git worktree *)',
  'Bash(git submodule *)',
  'Bash(git filter-branch *)',
  'Bash(git -c *)',
  'Bash(git -C *)',
  'Bash(git --*)',
];

function buildImplementationPrompt(
  contract: TaskContract,
  plan: TaskPlan,
  feedback?: string
): string {
  return [
    `Implementer denne planen i din nåværende arbeidskatalog (en isolert git worktree).`,
    `Endre KUN filer innenfor: ${contract.scope.allowedPaths.join(', ')}.`,
    contract.scope.disallowedPaths.length > 0
      ? `Rør ALDRI: ${contract.scope.disallowedPaths.join(', ')}.`
      : '',
    contract.scope.immutablePaths.length > 0
      ? `Eksisterende filer som matcher disse mønstrene skal IKKE endres eller slettes (nye filer er lov): ${contract.scope.immutablePaths.join(', ')}.`
      : '',
    `Manifester, låsefiler og bygg-/test-/lintkonfigurasjon (package.json, lockfiler, tsconfig, vitest/jest/eslint-konfig, Dockerfile o.l.) er beskyttet${
      contract.scope.allowProtectedPaths.length > 0
        ? `; bare disse kan endres: ${contract.scope.allowProtectedPaths.join(', ')}`
        : ' og skal ikke endres'
    }. Agent-, CI-, IDE- og hook-konfigurasjon og hemmelighetsfiler kan aldri endres.`,
    `Mål: ${contract.goal}`,
    `Plan: ${plan.summary}`,
    `Steg: ${plan.steps.map((s) => `${s.order}. ${s.description}`).join(' | ')}`,
    `Akseptansekriterier som må oppfylles: ${contract.acceptanceCriteria.join('; ')}`,
    feedback
      ? `Dette er et NYTT FORSØK. Forrige forsøk feilet. Rett følgende konkret:\n${feedback}`
      : '',
    `Ikke commit. Orkestratoren committer alle endringer i worktreet når du er ferdig, og sjekker dem mot scope før noe annet skjer.`,
    `Ikke push. Ikke opprett pull request. Det gjør orkestratoren.`,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Ruter implementeringen til en tilgjengelig leverandør fra
 * contract.constraints.allowedImplementers, i prioritert rekkefølge, og kjører den i
 * `runner` (Docker-sandboxen, eller verten med --unsafe-host). Tilgjengelighet sjekkes der
 * agenten faktisk kjører. Kaster NoImplementerAvailableError dersom ingen av de tillatte
 * leverandørene finnes — later ALDRI som suksess.
 */
export async function implementTask(
  config: OrchestratorConfig,
  contract: TaskContract,
  plan: TaskPlan,
  worktreePath: string,
  runner: Runner,
  feedback?: string
): Promise<ImplementationOutcome> {
  const available: Set<ProviderName> = await runner.availableAgents();

  const prompt = buildImplementationPrompt(contract, plan, feedback);

  for (const candidate of contract.constraints.allowedImplementers) {
    if (!available.has(candidate)) continue;

    if (candidate === 'codex') {
      const res = await runCodex(prompt, config, {
        cwd: worktreePath,
        repoRoot: config.repoRoot,
        sandboxOverride: 'workspace-write',
        runner,
      });
      return {
        ok: res.ok,
        implementer: 'codex',
        summary: res.finalMessage || res.stdoutTail,
        stderrTail: res.stderrTail,
      };
    }

    if (candidate === 'claude') {
      const res = await runClaude(prompt, config, {
        cwd: worktreePath,
        repoRoot: worktreePath,
        permissionMode: 'acceptEdits',
        allowedTools: implementerAllowedTools(runner.kind),
        disallowedTools: IMPLEMENTER_DISALLOWED_TOOLS,
        runner,
      });
      return {
        ok: res.ok,
        implementer: 'claude',
        summary: res.resultText,
        stderrTail: res.stderrTail,
      };
    }
  }

  throw new NoImplementerAvailableError(
    `Ingen av de tillatte implementeringsleverandørene (${contract.constraints.allowedImplementers.join(', ')}) er tilgjengelig ${runner.kind === 'docker' ? 'i sandbox-imaget' : 'på verten'}. Kjør "doctor" for detaljer.`
  );
}
