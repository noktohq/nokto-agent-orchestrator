# Security policy

## Supported version

Security fixes are applied to the latest `main` branch only.

## Reporting

Report suspected vulnerabilities privately to `edin@nokto.no`. Do not open a
public issue for a security report. Do not include API keys, `GITHUB_TOKEN`
values, or client repository content in the report.

## Security model

The orchestrator delegates code changes to third-party AI providers (Claude
Code, OpenAI Codex, Google Gemini) and runs their output through structural
controls before a human ever sees a pull request. See the "Security" table
in [README.md](README.md) for the full control list (argument-based process
execution, binary allowlist, Git subcommand rules, force-push blocking, main
branch protection, base-branch preflight, worktree isolation, secret
scanning, audit-log redaction, Codex sandbox hard block, runtime provider
verification, process-group control, task state integrity).

Two boundaries worth calling out explicitly:

- **Changes are never merged automatically.** Every run ends in a pull
  request (or an earlier phase); a human always performs the merge.
- **Scope is enforced on the actual diff.** One path policy
  (`src/security/scope.ts`) is applied twice: to the plan's declared file list
  (`validator.ts`) and to what the implementer actually changed
  (`assertDiffWithinScope`). The diff check runs after every implementation
  attempt (before review, so also after each correction) and again right
  before push in `pr.ts`. See "Scope guard" below.
- **Pushes only reach agent branches.** See "Push guard" below.

## Scope guard

`assertDiffWithinScope(config, contract, worktree)` inspects the worktree with
read-only Git commands (`runCommand` with `readOnly`,
`-c core.fsmonitor=false -c core.hooksPath=/dev/null`,
`--no-ext-diff --no-textconv --no-renames --ignore-submodules=none --no-relative -z`).
Every call runs with `inspectionGitEnv()`: `GIT_NO_REPLACE_OBJECTS=1`,
`GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null` and no inherited `GIT_*`
variables. It checks:

- committed changes: `git diff --name-only` and `--raw` from the base commit to
  `HEAD`;
- every commit in `base..HEAD` on its own (`git rev-list --parents` +
  `git diff-tree -r -z --raw` against the parent), so a file that one commit
  adds and a later commit removes is still seen. Merge commits are rejected
  (`merge_commit`): the agent branch must be linear from the base. More than
  500 commits fails closed;
- uncommitted changes to tracked files: from the base commit to the working
  tree;
- untracked, non-ignored files: `git ls-files --others --exclude-standard -z`.

Before anything else it rejects a repository with `refs/replace/*` or
`info/grafts`: replace refs make `git diff` show a different tree than the one
`git push` sends (pack-objects ignores replacements), and grafts rewrite
ancestry and are not disabled by `GIT_NO_REPLACE_OBJECTS`.

The base is the commit the worktree was created from (`WorktreeHandle.baseSha`),
not `origin/<baseBranch>`: refs are shared between worktrees, so the
implementer could move that ref. `HEAD` must equal the agent branch and must
descend from the base commit.

Every changed path (renames count as delete + add; deletions are checked too)
is rejected when it is:

- unsafe: absolute, a backslash, `..` or `.` segment, an empty segment, a
  Windows drive, C0/C1 control characters, bidi controls, zero-width
  characters or BOM, invalid Unicode (lone surrogates, U+FFFD from non-UTF-8
  output), or not NFC-normalized;
- outside `scope.allowedPaths` (matched exactly) or inside
  `scope.disallowedPaths` (matched case-insensitively after NFKC folding, so
  `src/Secrets/k.ts` hits `src/secrets/**`);
- hard-blocked, case-insensitively after NFKC folding (`.github/workflowſ/`
  hits too). `HARD_BLOCKED_GLOBS` in `src/security/scope.ts` covers, in any
  directory unless noted:
  - Git metadata: `.git/**`, `.gitattributes`, `.gitmodules`;
  - GitHub and ownership: `.github/**` at the root, `CODEOWNERS`;
  - CI for other systems: GitLab, CircleCI, Jenkins, Azure Pipelines, Travis,
    Bitbucket, Buildkite, Drone, Woodpecker, AppVeyor, Cloud Build, CodeBuild,
    TeamCity, Semaphore, Tekton, Forgejo, Gitea, Codemagic;
  - agent instructions and configuration: `.claude/**`, `CLAUDE.md`,
    `CLAUDE.local.md`, `AGENTS.md`, `AGENTS.override.md`, `GEMINI.md`,
    `.mcp.json`, `.codex/**`, `.gemini/**`, `.cursor/**`, `.cursorrules`,
    `.windsurf/**`, `.windsurfrules`, `.clinerules`, `.roo/**`,
    `.continue/**`, `.aider.conf.yml`, `.junie/**`, `.amazonq/**`, `.kiro/**`;
  - IDE and environment: `.vscode/**`, `.idea/**`, `.zed/**`,
    `.devcontainer/**`, `.devcontainer.json`, `.envrc`;
  - Git hooks: `.husky/**`, pre-commit, lefthook, lint-staged;
  - package-manager configuration: `.npmrc`, `.yarnrc`, `.yarnrc.yml`,
    `.pnpmfile.*`, `.yarn/plugins/**`, `.yarn/releases/**`, `bunfig.toml`,
    `.pypirc`, `pip.conf`;
  - secret-scanner configuration: `.gitleaks.toml`, `.gitleaksignore`,
    `.secrets.baseline`;
  - secrets and keys: `.env`, `*.env`, `.env.*`, `config.json`, SSH keys and
    `.ssh/**`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`,
    `*.ppk`, service-account and `*credentials*.json`, `secrets.{yml,yaml,json}`,
    `.netrc`, `.git-credentials`, `.htpasswd`, kubeconfig, `.aws/**`.

  Exceptions: `.env.example`, `.env.sample` and `.env.template`. No contract
  field can open a hard-blocked path;

- protected (`protected`), case-insensitively after NFKC folding, unless the
  exact path is listed in `scope.allowProtectedPaths`: package manifests and
  lockfiles (npm, pnpm, Yarn, Bun, pip, Poetry, uv, Pipenv, setuptools,
  Bundler, Go, Cargo, Composer), TypeScript, Vite, Vitest, Jest, Playwright,
  Cypress, Karma, Mocha, pytest, tox and nox configuration, ESLint, Prettier
  and Biome configuration, `Makefile`, `justfile`, `Taskfile.yml`,
  Dockerfiles, `.dockerignore` and compose files (`PROTECTED_GLOBS`).
  `allowProtectedPaths` accepts only exact relative paths, no globs;
- a symlink (mode `120000`, or an untracked symlink);
- a submodule (mode `160000`) or an embedded Git repository;
- resolving outside the worktree (`realpath`, checked on the nearest existing
  parent for deleted paths).

In globs, `**/` matches whole path segments only: `docs/**/README.md` matches
`docs/README.md` and `docs/a/README.md`, not `docs/NOT_README.md`.

Files matching `scope.immutablePaths` (`immutable`) that exist on the base
commit must be unchanged in the net diff from the base to the worktree: a
content change, a deletion or a mode change is rejected. New files are
allowed, and so is a change that a later commit reverts.

It fails closed. A Git error, a timeout, output that is not `\0`-terminated or
was truncated at `runCommand`'s capture limit (counted in bytes; output is
decoded once, so a multibyte character split across pipe chunks stays intact),
`--raw` and `--name-only` that disagree, or no changes at all throws
`ScopeInspectionError`. A rule breach throws `ScopeViolationError`. In the
pipeline either one fails the task at once: no review, no further attempts, no
push. The event is written to the audit log as `scope_violation` (with `stage`
`after_implementation`, `before_worktree`, `secret_scan` or `before_push`).

## Secret gate

`src/orchestrator/secretGate.ts` scans with the patterns in
`src/security/secretScan.ts`: GitHub, GitLab, npm, Shopify, Stripe, OpenAI,
Anthropic, Google, AWS (key id and secret key), Slack (token and webhook),
SendGrid and Hugging Face tokens, JWTs, private keys with key material,
credentials in URLs, assignments to secret-named variables, and comments that
switch off secret scanners (`gitleaks:allow`, `pragma: allowlist secret`,
`trufflehog:ignore`). Generic rules require a digit and, for quoted values,
an entropy of at least 3.5 bits per character, and skip placeholders such as
`${VAR}` and `<password>`.

The scan runs three times:

1. **Before review**, after the scope guard: `git log -p` for every commit in
   `<baseSha>..<headSha>`, with the commit message, author and committer
   lines. The diff a reviewer receives has therefore been scanned.
2. **Before push**, in `pr.ts`, over the same range.
3. **Before PR creation**, over the pull-request title, body and labels.

A failed or truncated `git log` stops the task (`ScopeInspectionError`). A hit
throws `SecretsDetectedError`: the task ends in `failed`, nothing is pushed
and no pull request is created. The worktree is removed and the agent branch
is kept in the local repository for inspection (quarantine). The audit log
gets `secret_detected` with the stage, the pattern names and the branch, never
the matched text. A clean scan before review is recorded as
`secret_scan_passed`.

## Review fails closed

`src/orchestrator/reviewer.ts` and `secondaryReviewer.ts`:

- The reviewers get `git diff <baseSha> <headSha>` with the same flags as the
  scope guard: exactly the commit range that was checked and scanned. A
  failed, timed-out or truncated diff read is a rejected review.
- An empty diff, or a diff over 100,000 characters, is a rejected review. The
  diff is never truncated, so a reviewer cannot approve code it did not see.
- The output is parsed with a zod schema. Output without valid JSON, with the
  wrong shape, or with `approved` that is not a boolean is a rejected review.
- Severities are normalised (`critical` → `blocker`, `high`/`medium` →
  `major`, `low`/`warning` → `minor`, `note`/`nit` → `info`); an unknown
  severity counts as `blocker`.
- A `blocker` or `major` finding rejects the change even when `approved` is
  `true`.
- At least one review must come from a provider other than the implementer.
  Without one the task fails before verification
  (`independent_review_missing`), unless the contract sets
  `constraints.requireIndependentReview: false`
  (`independent_review_waived`).

## Git integrity between attempts and before push

Refs, objects and `.git/config` are shared by all worktrees, and the
implementer runs as the same OS user as the orchestrator.
`src/security/gitIntegrity.ts` keeps it from steering the orchestrator's own
Git calls:

- **Base fetched with an orchestrator-owned refspec.** `createWorktree` runs
  `git fetch --no-tags origin +refs/heads/<base>:refs/nokto/base/<task>` and
  reads that ref. A changed `remote.origin.fetch` or a moved
  `refs/remotes/origin/<base>` does not affect it.
- **Base locked per task.** The first attempt's base commit is stored in
  `TaskState.security.baseSha` and reused by every later attempt and on
  resume; later attempts fetch nothing.
- **Config fingerprint.** Before the first attempt the pipeline stores a
  SHA-256 of the repository's shared `config` (+ `config.worktree`) and the
  user's global Git config (`TaskState.security.gitConfigDigest`). It is
  checked before every new worktree and right before push. Any change
  (`remote.origin.url/pushurl/push`, `url.*.insteadOf`, `credential.helper`,
  `core.sshCommand`, `http.*`, `filter.*`, `core.hooksPath` …) fails the task.
- **Base must be on the remote.** Right before push, `assertBaseOnRemote`
  fetches the remote base again (own refspec) and requires the locked base to
  be its ancestor. Everything reachable from the base is then already on the
  remote, so the push only carries commits in `base..HEAD`, which the scope
  guard checked one by one.
- **Hooks and fsmonitor off everywhere.** All orchestrator Git calls
  (`fetch`, `worktree add/remove/prune`, `branch -D`, `symbolic-ref`, diff,
  push) run with `-c core.hooksPath=/dev/null -c core.fsmonitor=false`.
- **Secret scan and review see what is pushed.** The scans before review and
  before push read `git log -p` for every commit in `<baseSha>..<headSha>`;
  the reviewers get `git diff <baseSha> <headSha>`. Both use `--text --no-textconv --no-ext-diff
--no-renames --ignore-submodules=none` with replace objects off, so
  `* -diff` in `.gitattributes` or `.git/info/attributes` cannot turn content
  into "Binary files differ". Truncated or failed output stops the push.
- **No tokens for the agent.** The Claude and Codex CLIs and the verify
  commands (which run `package.json` scripts the agent may have written) get
  `agentEnv()`: no `GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_*TOKEN`,
  `GEMINI_API_KEY`, `NPM_TOKEN`, `NODE_AUTH_TOKEN`, `SSH_AUTH_SOCK` or `GIT_*`.
  The Claude implementer also gets `--disallowedTools` for `git push`,
  `git config`, `git remote`, `git update-ref`, `git replace`,
  `git symbolic-ref`, `git fetch`, `git worktree`, `git submodule`,
  `git filter-branch` and global options (`git -c`, `git -C`, `git --…`).

## Push guard

`assertPushAllowed` in `src/security/allowlist.ts` checks every `git push` the
orchestrator runs (including test commands from a task contract):

- every refspec must have exactly the form
  `<full commit id>:refs/heads/<agent prefix>…`, as `pr.ts` uses. A refspec
  without a colon is rejected (with `remote.origin.push` set, Git 2.43 sent
  `git push origin agent/x` to `main`), and so are symbolic sources (`HEAD`,
  branch names) and destinations without `refs/heads/` (Git would pick the
  ref type itself and could hit a tag on the remote);
- protected branches: always `main` and `master`; in `pr.ts` also the
  contract's `git.baseBranch` and the repository's actual default branch from
  `git symbolic-ref refs/remotes/origin/HEAD`, compared case-insensitively;
- the branch prefix must end with `/` (also enforced by the contract schema),
  so a prefix like `release` cannot admit `release-…`;
- blocked: force (`-f`, `--force*`, `+refspec`, combined short flags with `f`),
  deletion (`:branch`, `--delete`, `--prune`), `--all`, `--mirror`, `--tags`,
  pattern refspecs, a push without an explicit refspec, any remote other than
  `origin`, and unknown push options;
- Git global options are parsed, so `git -c … push` cannot hide the
  subcommand. `-C`, `--git-dir`, `--work-tree` and `-c` values outside a short
  allowlist (`core.fsmonitor=false`, `core.hooksPath=/dev/null`, …) are
  rejected.

`pr.ts` pushes exactly the commit the scope guard checked:
`git -c core.hooksPath=/dev/null -c core.fsmonitor=false push --no-verify origin <sha>:refs/heads/<agent-branch>`.

Chosen variant: when `origin/HEAD` cannot be read at push time, the push is
not stopped. The prefix requirement already keeps every branch outside the
agent prefix out of reach. Without an explicit policy (for example test
commands), the default is `main`/`master` protected and prefix `agent/`.

## Base-branch preflight

`src/security/baseProtection.ts` runs before every real `run` and `resume`
(not before dry-run). The base branch must:

- require a pull request with at least one approving review (ruleset rule
  `pull_request` with `required_approving_review_count >= 1`, or classic
  `required_pull_request_reviews`), and
- block force-push (ruleset rule `non_fast_forward`, or classic protection
  with `allow_force_pushes` disabled).

It reads `GET /repos/{owner}/{repo}/rules/branches/{branch}` and
`GET /repos/{owner}/{repo}/branches/{branch}/protection`. Only a 404 with
"Branch not protected" counts as unprotected; any other error means the
status is unknown. A missing `GITHUB_TOKEN`, an unknown repository or
protection that cannot be read stops the run (fail closed), unless the
requirements are already met by the source that could be read.
`--allow-unprotected-base` overrides; the override and the problems found are
written to the audit log (`base_protection_overridden`). A blocked run is
audited as `base_protection_failed`.

## Process control

`runCommand` (`src/providers/exec.ts`) starts every Claude, Codex and
verification process as the leader of its own process group. At timeout the
group gets SIGTERM, then SIGKILL after 5 seconds. When the leader exits, the
rest of the group is killed, so background processes started by an agent or
a test command do not outlive the step. The promise resolves even if a
detached descendant keeps stdout open. Groups still alive when the
orchestrator exits (including on SIGINT, SIGTERM and SIGHUP) are killed. A
process that calls `setsid()` leaves the group and is not reached.

## Task state

- Task ids are validated against the contract's id pattern before they are
  used as file names, so an id like `../x` cannot read or write outside the
  state directory.
- Stored state is validated with a zod schema when it is loaded. Invalid
  JSON, a wrong shape or a contract id that does not match the file name is
  an error, not a silent default.
- Each task has an exclusive lock file (`<id>.lock`, created with `O_EXCL`,
  holding pid and host). A lock from a dead process on the same host is
  taken over; a lock from another host is never taken over automatically.
- Dry-run state and audit go to separate `dry-run` directories and never
  overwrite the state of a real run.

## Known limitations

- **Known gaps are tests.** `tests/security/knownGaps.test.ts` and
  `tests/orchestrator/knownGaps.test.ts` describe the desired behaviour as
  expected failures (`it.fails`): interpreters (`node -e`, `npx -y`,
  `python3 -c`) and Git mutations in the repository root allowed by the
  binary allowlist (S4, S5), plan JSON not validated by type (F12), and
  resume, retry and cancel semantics (A3–A6).
- **The secret scanner only knows its patterns.** A secret in a format it has
  no rule for, or split across lines or files, is not found. gitleaks runs in
  this repository's own CI over pull-request commits, not inside the pipeline: it honours inline
  `gitleaks:allow` comments and ignore files in the scanned repository, so it
  would need its own allowlist configuration before it can act as a gate.
- **Reviewers can read more than the diff.** The Claude reviewer runs in
  plan mode with the repository root as working directory, and the Codex
  reviewer in a read-only sandbox in the worktree. Both can read files there,
  so a secret already in a readable file can reach the provider. The secret
  gate covers what the implementer committed, not what the repository already
  contains.
- **Immutability is checked on the net diff.** An intermediate commit may
  change an immutable file as long as a later commit restores it; every
  commit is still checked against the other path rules.
- The base-branch preflight cannot read ruleset bypass lists without admin
  access. A token whose owner is on a bypass list can still push to the base
  branch. The check runs once when a run starts.

- **The push guard does not bound the agent process.** It checks the
  orchestrator's own `git push`. The implementer runs as the same OS user with
  `Bash(node *)` and `Bash(python3 *)`, so it can still write to `.git`, to
  `~/.gitconfig` or to credential stores on disk, and reach the network. The
  tokens in the orchestrator's environment are no longer passed to it, and the
  config fingerprint, locked base and remote-base check stop the orchestrator
  from acting on what it changed, but credentials stored outside the
  environment (for example `gh auth` files or an SSH key without a passphrase)
  remain reachable. Run the implementer as a separate OS user or in a
  container without push credentials for a hard boundary.
- The config fingerprint is taken when a task starts. Tampering left behind
  by an earlier task in the same repository is not detected.
- `info/attributes` and `.git/info/exclude` are not fingerprinted. Attributes
  cannot hide content from the scan (`--text`), and excludes only affect
  untracked files, which are never pushed.
- The scope guard checks paths, not content. Review and secret scanning
  still cover what is inside the allowed files. `package.json` is protected,
  not hard-blocked: a contract that lists it in `allowProtectedPaths` lets the
  agent change its scripts, and the verify step runs them without tokens.
- Generated files that are neither committed nor ignored (for example test
  output) fail the check before push, even though only commits are pushed.
- Inspection calls ignore the global Git config. A repository that relies on
  `safe.directory` from global config (owned by another user) is expected to
  fail closed; this has not been tested.
- `pnpm audit --prod` reports no known vulnerabilities (verified
  2026-11-13). The full `pnpm audit` (including dev dependencies) reports one
  moderate advisory, GHSA-g3hv-75wg-m249, in `minimatch@10.2.6` via
  `@typescript-eslint/*`. Only `minimatch >=11.0.1` is patched, and the latest
  `@typescript-eslint` (8.72.2) still requires `minimatch ^10.2.2`, so it is
  left for an upstream fix instead of overriding a major version. It is a lint
  tool dependency and never ships in the runtime.
- Gemini is called over the network via `@google/genai` with no CLI sandbox;
  it is restricted to review roles and only ever receives diff text, never
  file-write access.
