import type { RunnerKind } from '../sandbox/runner.js';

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

/**
 * Leseroller (planlegging, validering, gjennomgang) kjører i plan-modus og får bare lese.
 * Skriving, skall og nett er sperret i tillegg, så rollen ikke avhenger av at plan-modus
 * alene holder igjen.
 */
export const READ_ONLY_ALLOWED_TOOLS = ['Read', 'Glob', 'Grep'];
export const READ_ONLY_DISALLOWED_TOOLS = [
  'Bash',
  'Write',
  'Edit',
  'NotebookEdit',
  'WebFetch',
  'WebSearch',
];
