/**
 * Command allowlist og destruktiv-kommando-blokkering.
 *
 * Alle kommandoer orkestratoren kjører — enten internt (git-operasjoner) eller
 * fra en oppgavekontrakts testRequirements.commands — går gjennom
 * assertCommandAllowed() før spawn. Ingen shell-strenger tolkes; kall skjer
 * alltid som argv-arrays (execFile, aldri exec/shell:true), så command
 * injection via mellomrom/`;`/`&&` er ikke mulig i utgangspunktet. Denne
 * modulen er et andre lag: den nekter binærer og delkommandoer som ikke er
 * eksplisitt tillatt.
 */

export class CommandNotAllowedError extends Error {}

const ALLOWED_BINARIES = new Set([
  'git',
  'pnpm',
  'npm',
  'npx',
  'node',
  'tsc',
  'vitest',
  'eslint',
  'prettier',
  'python3',
  'pytest',
]);

const BLOCKED_GIT_SUBCOMMANDS = new Set(['reset', 'clean', 'filter-branch', 'filter-repo']);

const FORCE_FLAGS = new Set(['-f', '--force', '--force-with-lease']);

/**
 * Regler for `git push`. Uten policy gjelder standarden: main og master er beskyttet,
 * og målet må være en gren under `agent/`.
 */
export interface PushPolicy {
  /** Grener som aldri kan være push-mål, i tillegg til main og master. */
  protectedBranches: readonly string[];
  /** Push-mål må være `refs/heads/<branchPrefix>…`. */
  branchPrefix: string;
}

export const ALWAYS_PROTECTED_BRANCHES: readonly string[] = ['main', 'master'];
export const DEFAULT_PUSH_BRANCH_PREFIX = 'agent/';

export interface CommandContext {
  /** Absolutt sti kommandoen kjøres fra. */
  cwd: string;
  /** Repoets rot — mutasjons-git-kommandoer nektes her, kun i worktrees. */
  repoRoot: string;
  /**
   * Kallet påstår at det bare leser. I repo-roten må subkommandoen da faktisk være en
   * ren lesekommando (se isReadOnlyGitInvocation); ellers nektes den.
   */
  readOnly?: boolean;
  /**
   * Orkestratorens egne mutasjoner i repo-roten: `worktree add/remove/prune`, `branch -D`
   * og `fetch` til en ref orkestratoren eier. Må settes eksplisitt; testkommandoer fra en
   * kontrakt får det aldri.
   */
  internalMutation?: boolean;
  /** Push-regler for denne kommandoen. Utelatt = standardpolicy (se PushPolicy). */
  pushPolicy?: PushPolicy;
}

/** Subkommandoer som bare leser, uansett argumenter. */
const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  'status',
  'log',
  'diff',
  'show',
  'rev-parse',
  'rev-list',
  'diff-tree',
  'merge-base',
  'cat-file',
  'for-each-ref',
  'ls-files',
  'ls-remote',
  'version',
]);

/** Mutasjoner orkestratoren selv gjør i repo-roten, bare med `internalMutation`. */
const INTERNAL_MUTATION_GIT_SUBCOMMANDS = new Set(['worktree', 'branch', 'fetch']);

/**
 * Ren lesekommando i repo-roten. `remote` og `symbolic-ref` leser bare i bestemte former:
 * `remote`, `remote -v`, `remote get-url <navn>` og `symbolic-ref [--quiet] [--short] <ref>`.
 * `remote set-url`, `fetch`, `branch -f` o.l. muterer og er ikke lesekommandoer (S5).
 */
function isReadOnlyGitInvocation(args: readonly string[]): boolean {
  const [sub, ...rest] = args;
  if (sub === undefined) return false;
  if (READ_ONLY_GIT_SUBCOMMANDS.has(sub)) return true;
  if (sub === 'remote') {
    return rest.length === 0 || (rest.length === 1 && rest[0] === '-v') || rest[0] === 'get-url';
  }
  if (sub === 'symbolic-ref') {
    const positional = rest.filter((a) => !a.startsWith('-'));
    const flagsOk = rest
      .filter((a) => a.startsWith('-'))
      .every((a) => a === '--quiet' || a === '-q' || a === '--short');
    return flagsOk && positional.length === 1;
  }
  return false;
}

export function assertCommandAllowed(argv: readonly string[], ctx: CommandContext): void {
  const [bin, ...args] = argv;
  if (!bin) {
    throw new CommandNotAllowedError('Tom kommando er ikke tillatt.');
  }
  if (!ALLOWED_BINARIES.has(bin)) {
    throw new CommandNotAllowedError(
      `Binær "${bin}" er ikke på allowlisten. Tillatt: ${[...ALLOWED_BINARIES].join(', ')}`
    );
  }

  if (bin === 'git') {
    assertGitCommandAllowed(args, ctx);
    return;
  }
  assertNoInlineCode(bin, args);
}

/** Verdier for `--import`/`--require`/`--loader` som er kode, ikke en modul på disk. */
const INLINE_MODULE_RE = /^(data:|https?:)/i;

/**
 * S4: tolkere og pakkekjørere kan ikke få kode inline eller hente pakker fra nett.
 * Kommandoene kjører fortsatt kode fra repoet (scripts, tester); den hard grensen for det er
 * sandkassen, ikke denne listen.
 */
function assertNoInlineCode(bin: string, args: readonly string[]): void {
  const deny = (why: string): never => {
    throw new CommandNotAllowedError(`${bin} ${why} er ikke tillatt (S4).`);
  };

  if (bin === 'node') {
    for (let i = 0; i < args.length; i++) {
      const a = args[i] ?? '';
      if (a === '--') break;
      if (!a.startsWith('-')) break; // første ikke-flagg er skriptet; resten er dets argumenter
      if (a === '-') deny('med skript fra stdin');
      if (/^--(eval|print)(=|$)/.test(a) || /^-[A-Za-z]*[ep][A-Za-z]*$/.test(a)) {
        deny(`${a} (inline kode)`);
      }
      const m = /^(--import|--require|-r|--loader|--experimental-loader)(?:=(.*))?$/.exec(a);
      if (m) {
        const value = m[2] ?? args[i + 1] ?? '';
        if (INLINE_MODULE_RE.test(value)) deny(`${m[1]} ${value.slice(0, 40)} (inline modul)`);
        if (m[2] === undefined) i += 1;
      }
    }
    return;
  }

  if (bin === 'python3') {
    for (const a of args) {
      if (!a.startsWith('-')) break;
      if (a === '-') deny('med skript fra stdin');
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(a)) deny(`${a} (inline kode)`);
      if (a === '-m') break; // modulnavnet og argumentene tilhører modulen
    }
    return;
  }

  // npx / npm exec / npm x laster ned og kjører pakker som ikke er installert, også uten -y
  // når stdin ikke er en terminal. Bare lokalt installerte binærer: krever --no.
  const execArgs =
    bin === 'npx'
      ? args
      : bin === 'npm' && (args[0] === 'exec' || args[0] === 'x')
        ? args.slice(1)
        : null;
  if (execArgs !== null) {
    let noInstall = false;
    for (const a of execArgs) {
      if (a === '--') break;
      if (!a.startsWith('-')) break;
      if (a === '--no' || a === '--no-install' || a === '--yes=false') noInstall = true;
      if (/^(-y|--yes(=true)?|-p|--package(=.*)?|-c|--call(=.*)?)$/.test(a)) {
        deny(`${a} (henter eller kjører vilkårlig pakke/kode)`);
      }
    }
    if (!noInstall) {
      deny(
        'uten --no: kan laste ned og kjøre en pakke fra registeret. Bruk "npx --no <bin>" eller "pnpm exec <bin>"'
      );
    }
    return;
  }

  if (bin === 'pnpm' && (args[0] === 'dlx' || args[0] === 'create')) {
    deny(`${args[0]} (henter og kjører en pakke fra registeret)`);
  }
}

/**
 * `-c`-verdier orkestratoren selv bruker. Alt annet nektes: `-c alias.x=!cmd`,
 * `-c remote.origin.push=…`, `-c core.sshCommand=…` o.l. kan kjøre kode eller
 * sende en push et annet sted enn argumentene viser.
 */
const ALLOWED_GIT_CONFIG_OVERRIDES = new Set([
  'core.fsmonitor=false',
  'core.hookspath=/dev/null',
  'core.quotepath=false',
  'color.ui=false',
  'commit.gpgsign=false',
]);

const ALLOWED_GIT_GLOBAL_FLAGS = new Set(['--no-pager']);

/**
 * Skiller globale git-opsjoner (`git -c k=v push …`) fra subkommandoen, slik at
 * reglene under gjelder den faktiske subkommandoen og ikke `-c`.
 */
function splitGitInvocation(args: readonly string[]): string[] {
  let i = 0;
  while (i < args.length) {
    const a = args[i] ?? '';
    if (!a.startsWith('-')) break;
    if (a === '-c') {
      const kv = args[i + 1];
      if (kv === undefined) {
        throw new CommandNotAllowedError('git -c mangler verdi.');
      }
      if (!ALLOWED_GIT_CONFIG_OVERRIDES.has(kv.toLowerCase())) {
        throw new CommandNotAllowedError(`git -c "${kv}" er ikke tillatt.`);
      }
      i += 2;
      continue;
    }
    if (ALLOWED_GIT_GLOBAL_FLAGS.has(a)) {
      i += 1;
      continue;
    }
    throw new CommandNotAllowedError(
      `Global git-opsjon "${a}" er ikke tillatt (f.eks. -C, --git-dir og --work-tree kan flytte kommandoen ut av worktreet).`
    );
  }
  return args.slice(i);
}

function assertGitCommandAllowed(rawArgs: readonly string[], ctx: CommandContext): void {
  const args = splitGitInvocation(rawArgs);
  const sub = args[0];
  if (sub === undefined) {
    throw new CommandNotAllowedError('git-kommando mangler subkommando.');
  }

  if (BLOCKED_GIT_SUBCOMMANDS.has(sub)) {
    throw new CommandNotAllowedError(
      `git ${sub} er blokkert — destruktiv historikk-/arbeidskopi-operasjon.`
    );
  }

  if (sub === 'push') {
    assertPushAllowed(args.slice(1), ctx);
  }

  if (sub === 'checkout' && args.includes('--')) {
    throw new CommandNotAllowedError(
      'git checkout -- <path> er blokkert — kan forkaste ukommitert arbeid.'
    );
  }

  const isNormalizedPath = (p: string): string => p.replace(/\/+$/, '');
  const inRepoRoot = isNormalizedPath(ctx.cwd) === isNormalizedPath(ctx.repoRoot);
  if (!inRepoRoot) return;

  if (isReadOnlyGitInvocation(args)) return;
  if (ctx.internalMutation === true && INTERNAL_MUTATION_GIT_SUBCOMMANDS.has(sub)) return;
  // Karantenebundel (S14): `bundle create` skriver en fil utenfor repoet og endrer ingen ref.
  // `bundle unbundle` og `bundle verify` er ikke med.
  if (ctx.internalMutation === true && sub === 'bundle' && args[1] === 'create') return;
  throw new CommandNotAllowedError(
    `git ${sub} nektet i repo-roten (${ctx.repoRoot}). Bare rene lesekommandoer kjører her; muterende git-kommandoer skal kjøre i en isolert worktree.`
  );
}

const PUSH_FLAGS_ALLOWED = new Set([
  '-u',
  '--set-upstream',
  '--no-verify',
  '-q',
  '--quiet',
  '-v',
  '--verbose',
  '--porcelain',
  '-n',
  '--dry-run',
  '--atomic',
  '--progress',
  '--no-progress',
]);
const PUSH_SHORT_FLAGS_ALLOWED = new Set(['u', 'q', 'v', 'n']);
const PUSH_OPTIONS_WITH_VALUE = new Set(['-o', '--push-option']);

/** Gyldig grennavn uten git-spesialsyntaks (`..`, `@{`, `*`, `~`, `^`, `:` osv.). */
const SAFE_BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

function forceError(flag: string): CommandNotAllowedError {
  return new CommandNotAllowedError(
    `git push med "${flag}" er blokkert — force-push er aldri tillatt.`
  );
}

/** Kilde i en push-refspec: en full commit-id (SHA-1 eller SHA-256). */
const PUSH_SRC_SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/**
 * Push-vakt. Strengeste variant: hver refspec må ha nøyaktig formen
 * `<full commit-id>:refs/heads/<agentprefiks>…`, slik orkestratoren selv pusher. Målet
 * kan aldri være en beskyttet gren (main, master, kontraktens baseBranch, origin/HEAD).
 *
 * Alt som lar git selv velge eller tolke målet nektes: ingen refspec, refspec uten
 * kolon (`remote.origin.push` i konfig kan sende `agent/x` til `main`), symbolske
 * kilder (`HEAD`, grennavn), mål uten `refs/heads/` (DWIM kan treffe en tag på
 * remote), `--all`, `--mirror`, mønster-refspecs, sletting, force og tags.
 */
function assertPushAllowed(args: readonly string[], ctx: CommandContext): void {
  const policy = ctx.pushPolicy;
  const prefix = policy?.branchPrefix ?? DEFAULT_PUSH_BRANCH_PREFIX;
  if (!prefix.endsWith('/') || prefix.length < 2) {
    throw new CommandNotAllowedError(
      `Grenprefikset "${prefix}" må slutte på "/" (f.eks. "agent/"): ellers kan push treffe grener som "${prefix}…".`
    );
  }
  const protectedSet = new Set(
    [...ALWAYS_PROTECTED_BRANCHES, ...(policy?.protectedBranches ?? []), 'HEAD'].map((b) =>
      b.toLowerCase()
    )
  );

  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--') {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (!a.startsWith('-')) {
      positional.push(a);
      continue;
    }
    if (FORCE_FLAGS.has(a) || a.startsWith('--force')) throw forceError(a);
    if (PUSH_FLAGS_ALLOWED.has(a)) continue;
    if (PUSH_OPTIONS_WITH_VALUE.has(a)) {
      i += 1;
      continue;
    }
    if (a.startsWith('--push-option=')) continue;
    if (/^-[A-Za-z]{2,}$/.test(a)) {
      const letters = a.slice(1).split('');
      if (letters.includes('f')) throw forceError(a);
      if (letters.every((l) => PUSH_SHORT_FLAGS_ALLOWED.has(l))) continue;
    }
    throw new CommandNotAllowedError(`git push-opsjon "${a}" er ikke tillatt.`);
  }

  const [remote, ...refspecs] = positional;
  if (remote === undefined || refspecs.length === 0) {
    throw new CommandNotAllowedError(
      'git push uten eksplisitt remote og refspec er blokkert — målet ville blitt valgt av git-konfigurasjonen.'
    );
  }
  if (remote !== 'origin') {
    throw new CommandNotAllowedError(
      `git push til "${remote}" er blokkert — kun origin er tillatt.`
    );
  }

  for (const refspec of refspecs) {
    if (refspec.startsWith('+')) throw forceError(refspec);
    if (refspec.includes('*')) {
      throw new CommandNotAllowedError(`git push med mønster-refspec "${refspec}" er blokkert.`);
    }
    const colon = refspec.indexOf(':');
    if (colon === 0) {
      throw new CommandNotAllowedError(`git push "${refspec}" sletter en remote-ref — blokkert.`);
    }
    if (colon === -1) {
      throw new CommandNotAllowedError(
        `git push-refspec "${refspec}" uten eksplisitt mål er blokkert — git-konfigurasjonen (remote.origin.push) kan velge et annet mål.`
      );
    }
    const src = refspec.slice(0, colon);
    const dst = refspec.slice(colon + 1);
    if (dst === '' || dst.includes(':')) {
      throw new CommandNotAllowedError(`git push-refspec "${refspec}" er ugyldig.`);
    }
    if (!dst.startsWith('refs/heads/')) {
      throw new CommandNotAllowedError(
        `git push mot "${dst}" er blokkert — målet må være en full grenref (refs/heads/…).`
      );
    }
    const branch = dst.slice('refs/heads/'.length);

    if (protectedSet.has(branch.toLowerCase())) {
      throw new CommandNotAllowedError(
        `git push mot "${branch}" er blokkert. Orkestratoren pusher aldri direkte til en beskyttet gren (${[...protectedSet].join(', ')}) — kun til agent-branches, PR kreves for merge.`
      );
    }
    if (
      !SAFE_BRANCH_RE.test(branch) ||
      branch.includes('..') ||
      branch.includes('//') ||
      branch.endsWith('/') ||
      branch.endsWith('.lock') ||
      branch.split('/').some((seg) => seg.startsWith('.'))
    ) {
      throw new CommandNotAllowedError(`git push mot "${dst}" er blokkert — ugyldig grennavn.`);
    }
    if (!branch.startsWith(prefix) || branch.length <= prefix.length) {
      throw new CommandNotAllowedError(
        `git push mot "${branch}" er blokkert — målet må være en gren under agentens grenprefiks "${prefix}".`
      );
    }
    if (!PUSH_SRC_SHA_RE.test(src)) {
      throw new CommandNotAllowedError(
        `git push fra "${src}" er blokkert — kilden må være en full commit-id (den sjekkede commiten).`
      );
    }
  }
}
