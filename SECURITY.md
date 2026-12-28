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
scanning, Docker sandbox, orchestrator commit, audit log with redaction and
hash chain, Codex
sandbox hard block, runtime provider verification, process-group control,
task state integrity).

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
- **Every agent runs in a container.** The implementer can write the
  worktree and nothing else; the planner, the plan validator and the
  reviewers get their working directory read-only. None of them sees host
  credentials, and all reach only allowlisted hosts. See "Sandbox" below.
- **A model answer is never trusted by shape.** Plans, plan validations and
  reviews must follow a JSON schema and are validated with zod. A failed call
  or a wrong shape never approves anything. See "Structured output" below.

## Sandbox

`src/sandbox/` runs every agent role (planning, plan validation,
implementation, review, secondary review) and the verification commands in
Docker. `openRunner` opens one sandbox per task (and one per standalone
`plan`, `review` or `verify`); every call runs in a new container that is
removed afterwards (`docker rm -f`, also on timeout and cancellation). The
prompt reaches the agent CLI on stdin (`docker run -i`), never in an argv.

Container (`buildContainerArgv` in `src/sandbox/docker.ts`):

- `--read-only` root filesystem, tmpfs for `/tmp` and an empty HOME
  (`/home/agent`), `--cap-drop ALL`, `--security-opt no-new-privileges`,
  `--pids-limit` (default 1024), `--init`, `--pull never`, and the
  orchestrator's uid:gid (`0:0` with rootless Docker, which maps to the
  orchestrator's user).
- Mounts: the working directory, read-write for the implementer and
  verification and read-only for every other role (planning and plan
  validation use the repository root, review the worktree); the repository's
  shared Git directory read-only; over its `config` a sanitized copy,
  read-only. Codex also gets
  its own temporary directory for the last message. Nothing else from the
  host is mounted: no `~/.gitconfig`, `~/.ssh`, `~/.config/gh`, `~/.claude`
  or `~/.codex`.
- The sanitized Git config (`src/sandbox/gitConfig.ts`) keeps only
  `core.repositoryformatversion`, `filemode`, `bare`, `ignorecase`,
  `precomposeunicode`, `symlinks`, `logallrefupdates` and the
  `extensions.*` keys the repository format needs, with simple values. No
  remotes, `url.*`, `credential.*`, `http.*`, `filter.*`, `core.hooksPath`,
  `core.sshCommand` or `include*`. With the Git directory read-only, the
  agent can neither commit nor push from the container.
- Environment: built from an allowlist, not from the host environment.
  Every call gets HOME, `LANG`, `CI=1` and the proxy variables. The agent
  also gets the provider variables `ANTHROPIC_API_KEY`,
  `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_OAUTH_TOKEN`,
  `OPENAI_API_KEY`, `OPENAI_BASE_URL` and `CODEX_API_KEY`, passed by name so
  the values never appear in an argv. Verification gets none of them.

Network: the container sits on an `--internal` Docker network. Its only
exit is an egress proxy (`sandbox/egress-proxy.mjs`) in its own container,
connected to that network and to a second, outbound one. The proxy accepts
only `CONNECT` to exact `host:port` pairs on its allowlist:
`api.anthropic.com`, `api.openai.com` and `registry.npmjs.org` on port 443,
plus `AGENT_SANDBOX_ALLOW_HOSTS`. Every other request gets 403 and is logged
as `deny`. A connection that ignores `HTTPS_PROXY` has no route out.

Failure: missing Docker, missing image, invalid settings or a proxy that
does not start fail the task before any state is stored, audited as
`sandbox_unavailable`. A provider CLI missing from the image is
`provider_unavailable`: the implementer moves on to the next provider in
`allowedImplementers` (`implementer_unavailable`), the reviewers to the next
in `reviewers` or `secondaryReviewers`. A ready sandbox is audited as `sandbox_ready`.
`--unsafe-host` (MCP: `unsafeHost`) runs on the host instead and is audited
as `sandbox_disabled`; then the agent gets `agentEnv()` (an allowlist of
names) and verification `verifyEnv()` with an empty temporary HOME, but
nothing bounds file or network access.

`tests/sandbox/docker.integration.test.ts` checks this against real Docker
(`NOKTO_SANDBOX_DOCKER=1`): host credential files are invisible, unlisted
hosts and ports get 403, an allowed host is reachable through the proxy and
not directly, foreign variables are absent, Git has no remote and cannot
commit or push, only the worktree is writable, a read-only call can write
neither the worktree nor the repository root, input over 128 KiB reaches the
agent on stdin, a timeout and an abort remove the container, and `close()`
removes proxy and networks.

## Structured output

`src/providers/provider.ts`, `src/orchestrator/modelCall.ts`,
`src/orchestrator/schemas.ts`:

- Planning, plan validation and review send a JSON schema with the call:
  `claude --json-schema`, `codex exec --output-schema <file>`, Gemini
  `responseJsonSchema`. The answer is validated with a zod schema whatever
  the provider claims: a plan needs at least one step with typed fields, a
  review a boolean `approved` and typed findings. An answer with several
  different valid objects is rejected as ambiguous.
- A failed call, a timeout or an answer with the wrong shape is a
  `ProviderCallError`, never an approval or a rejection. The step is retried
  (`AGENT_STEP_RETRIES`, default 1) and the task then stops as
  `provider_error`, which can be resumed.
- Each call is audited as `provider_call` with role, provider, model,
  duration, tokens and cost (when reported). Prompts and answers are not
  written to the audit log.
- `TaskRun` enforces the task's deadline (`timeoutMinutes`), budget
  (`maxCostUsd`) and cancellation on every call: the call gets at most the
  time left, Claude gets `--max-budget-usd` capped by what is left of the
  budget, and a running call is aborted through an `AbortSignal` when the
  task is cancelled or the deadline passes. `maxTotalMinutes` limits the
  running time across `resume`. A stopped call is still counted and audited.

## Orchestrator commit

The implementer is told not to commit, and the Claude implementer is denied
the Git commands that could reach a remote or rewrite refs. After a
successful implementation the pipeline checks the config fingerprint, then
`commitImplementation` (`src/orchestrator/commit.ts`) commits every change
in the worktree: `git add --all` and `git commit --no-verify` with
`commit.gpgsign=false`, hooks and fsmonitor off, no system or global config,
and a fixed identity (`AGENT_COMMIT_NAME`/`AGENT_COMMIT_EMAIL`, default
`nokto-agent <nokto-agent@noreply.invalid>`). The new head is recorded as
`implementation_committed`. The scope guard, the secret scan, the review and
the push all work on that commit.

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
The attempt's commits are then saved as a `git bundle` in quarantine before
the branch is deleted (see "Audit trail" below).

## Secret gate

`src/orchestrator/secretGate.ts` scans in two layers. The first uses the
patterns in `src/security/secretScan.ts`: GitHub, GitLab, npm, Shopify, Stripe, OpenAI,
Anthropic, Google, AWS (key id and secret key), Slack (token and webhook),
SendGrid and Hugging Face tokens, JWTs, private keys with key material,
credentials in URLs, assignments to secret-named variables, and comments that
switch off secret scanners (`gitleaks:allow`, `pragma: allowlist secret`,
`trufflehog:ignore`). Generic rules require a digit and, for quoted values,
an entropy of at least 3.5 bits per character, and skip placeholders such as
`${VAR}` and `<password>`.

The second layer is gitleaks (`src/security/gitleaks.ts`) with its default
rules, on the same text: `gitleaks stdin --config <file> --no-banner
--report-format json --report-path - --redact --ignore-gitleaks-allow
--exit-code 2 --log-level error`, run in a temporary directory. The
configuration file only extends the default rules (`[extend] useDefault =
true`), so the scanned repository's `.gitleaks.toml`, `.gitleaksignore` and
`gitleaks:allow` comments have no effect. Exit code 2 with findings is a hit;
any other non-zero exit, a timeout, a report that is not a JSON array, or exit
2 with an empty report stops the task (`ScopeInspectionError`). Only rule ids
are used, never the matched text. `AGENT_GITLEAKS` selects the mode: `auto`
(default) skips the layer when the binary is missing, `required` stops the
task, `off` skips it. `secret_scan_passed` records whether the layer ran.

The scan runs three times:

1. **Before review**, after the scope guard: `git log -p` for every commit in
   `<baseSha>..<headSha>`, with the commit message, author and committer
   lines. The diff a reviewer receives has therefore been scanned.
2. **Before push**, in `pr.ts`, over the same range.
3. **Before PR creation**, over the pull-request title, body and labels.

A failed or truncated `git log` stops the task (`ScopeInspectionError`). A hit
in either layer throws `SecretsDetectedError` (gitleaks hits are named
`gitleaks:<rule-id>`): the task ends in `failed`, nothing is pushed
and no pull request is created. The worktree is removed and the agent branch
is kept in the local repository for inspection (quarantine). It is not
written to a bundle: a file holding the secret would be one more copy of it.
The audit log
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
- The output must follow the review JSON schema and is parsed with zod.
  Output without valid JSON, with the wrong shape, or with `approved` that is
  not a boolean is a provider error: the step is retried and the task then
  stops as `provider_error`. It never approves.
- Claude and Codex review in the sandbox with the worktree read-only. Gemini
  receives only the diff text.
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

Refs, objects and `.git/config` are shared by all worktrees. In the sandbox
the implementer sees them read-only; with `--unsafe-host` it runs as the same
OS user as the orchestrator and can write them.
`src/security/gitIntegrity.ts` keeps either case from steering the
orchestrator's own Git calls:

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
  `bundle create`, push) run with `-c core.hooksPath=/dev/null -c core.fsmonitor=false`.
- **Secret scan and review see what is pushed.** The scans before review and
  before push read `git log -p` for every commit in `<baseSha>..<headSha>`;
  the reviewers get `git diff <baseSha> <headSha>`. Both use `--text --no-textconv --no-ext-diff
--no-renames --ignore-submodules=none` with replace objects off, so
  `* -diff` in `.gitattributes` or `.git/info/attributes` cannot turn content
  into "Binary files differ". Truncated or failed output stops the push.
- **No tokens for the agent.** Agent and verification environments are
  built from allowlists (`src/sandbox/env.ts`), never by removing names from
  the host environment. On the host, `agentEnv()` passes `PATH`, `HOME`,
  locale, terminal, proxy and CA variables and the `CLAUDE_*`,
  `ANTHROPIC_*`, `OPENAI_*` and `CODEX_*` prefixes; `verifyEnv()` passes no
  provider variables and an empty HOME. `GITHUB_TOKEN`, `GH_TOKEN`,
  `GEMINI_API_KEY`, `NPM_TOKEN`, `AWS_*`, `DATABASE_URL`, `SSH_AUTH_SOCK`
  and `GIT_*` never reach either. In the sandbox the environment is smaller
  still (see "Sandbox"). The Claude implementer also gets
  `--disallowedTools` for `git push`, `git credential`, `git send-pack`,
  `git bundle`, `git config`, `git remote`, `git update-ref`, `git replace`,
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
verification process as the leader of its own process group. At timeout, at
the task's deadline and on `cancel` (through an `AbortSignal`) the group
gets SIGTERM, then SIGKILL after 5 seconds. When the leader exits, the
rest of the group is killed, so background processes started by an agent or
a test command do not outlive the step. The promise resolves even if a
detached descendant keeps stdout open. Groups still alive when the
orchestrator exits (including on SIGINT, SIGTERM and SIGHUP) are killed. A
process that calls `setsid()` leaves the group and is not reached. In the
sandbox the process group is the Docker CLI; the container itself is removed
with `docker rm -f` when the call ends, so a `setsid()` process inside it
does not survive either.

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
- `resume` continues only from a commit the orchestrator made: the worktree
  and the agent branch must point at the stored `headSha`, otherwise the task
  stops as `policy_violation`. The scope guard and the secret scan run again
  before review and before push. An attempt without a commit is discarded
  (worktree and branch removed).
- `publish` applies the same checks before it pushes a completed task whose
  pull-request creation failed: base-branch preflight, unchanged Git config
  fingerprint, the orchestrator's commit, scope guard, remote base and both
  secret-scan layers.

## Audit trail

`src/audit.ts` writes one JSON line per event to `<auditDir>/<id>.jsonl`,
after redacting secrets. Each line carries:

- `seq`: its line number in the file, from 0;
- `prevHash`: the previous line's `hash`, or 64 zeros on the first line. A
  file written before the chain existed is continued with the SHA-256 of the
  raw last line;
- `hash`: SHA-256 of `JSON.stringify` of the line without `hash`.

Data keys named `ts`, `taskId`, `type`, `seq`, `prevHash` or `hash` are
stored as `data.<key>`, so event data cannot overwrite the chain fields. Only
one process writes a task's file at a time: `run`, `resume` and `publish`
hold the task lock, and `cancel` writes nothing.

`nokto-agent audit verify` (`verifyAuditFile`) recomputes every hash and
reports a line that is not JSON, a line without `hash` after the chain
started, content that does not match its `hash`, a `prevHash` that does not
point at the previous line, and a wrong `seq`. It exits with code 1 when a
file fails and prints `head`, the last line's hash.

**Quarantine bundle.** When the scope guard, the Git integrity check or a
moved branch stops an attempt (`policy_violation`), `src/security/quarantine.ts`
runs `git bundle create <file> refs/heads/<branch> ^<base>` before the branch
is deleted. It runs through `runCommand` with the orchestrator's safety
flags (`-c core.hooksPath=/dev/null -c core.fsmonitor=false`) and the
inspection environment; the allowlist accepts `bundle create` in the
repository root only from the orchestrator itself (`internalMutation`). The
file is `<taskId>-attempt-<n>-<head12>.bundle` in `<auditDir>/quarantine`
(`AGENT_ORCH_QUARANTINE_DIR`). A new directory is created with mode 0700;
the file gets mode 0600. The
`quarantine_bundle` event records path, SHA-256, size, branch, head and base.
A branch with no commits beyond the base is not bundled
(`quarantine_bundle_skipped`). If the bundle cannot be written
(`quarantine_bundle_failed`), the branch is kept locally. A missing
independent review deletes the branch without a bundle: nothing in it broke a
rule. A secret finding keeps the branch and writes no bundle.

**OTLP export.** With `OTEL_EXPORTER_OTLP_ENDPOINT` (or the per-signal
endpoints) set, `src/telemetry/otlp.ts` sends every audit line as an OTLP log
record, with `nokto.audit.seq`, `nokto.audit.hash` and
`nokto.audit.prev_hash`, and every `provider_call` as a span, over OTLP/HTTP
JSON. Endpoints must be `http` or `https` without a user name or password;
credentials go in `OTEL_EXPORTER_OTLP_HEADERS`, and `doctor` shows only the
header names. A failed or slow receiver never stops a task: transient errors
are retried, all attempts for a batch share `OTEL_EXPORTER_OTLP_TIMEOUT`, and
when the run ends the failure is written to the audit file only, as
`telemetry_export_failed`. A receiver that
keeps the hashes is the copy outside the machine that shows a rewritten
tail.

## Known limitations

- **The gaps from the December 2026 audit are closed.** Plan JSON validated
  by type (F12) and resume, retry and cancel semantics (A3–A6) were written as
  expected failures (`it.fails`) and now run as regular tests in
  `tests/orchestrator/planner.test.ts` and `tests/orchestrator/resume.test.ts`.
  Inline interpreter code (S4) and Git mutations in the repository root (S5)
  are blocked by the allowlist.
- **The secret scanners only know their rules.** A secret in a format
  neither the patterns nor gitleaks' default rules cover, or split across
  lines or files, is not found. With `AGENT_GITLEAKS=auto` and no binary,
  only the first layer runs; `doctor` shows it.
- **The planner and the reviewers can read more than they need.** Planning
  and plan validation mount the repository root read-only, including files
  that are not committed: a `.env` file, and the state, audit and worktree
  directories when they are under the root. They default to the
  orchestrator's package directory, which is inside the repository when the
  orchestrator is installed there as a dependency. Review mounts the
  worktree read-only. A secret in a readable file can reach the provider. The
  secret gate covers what the implementer committed, not what the repository
  already contains. This was also true before, when these roles ran on the
  host with the same working directories.
- **The budget is not a complete cost limit.** Codex and Gemini report tokens
  but no cost. With a price from the operator the cost is an estimate, and
  without one it is not limited by `maxCostUsd`. Only Claude can stop a call
  at a cost limit. A call stopped by timeout, deadline or cancellation is
  counted, but its cost is ukjent unless the provider reported it before it
  exited; whether the real Claude CLI does so after SIGTERM is ukjent. Calls
  without a complete cost are counted in `unpricedCalls`, and the budget can
  be exceeded by them. The shared limit of `run-queue` (`--max-cost-usd`) has
  the same gaps; the queue warns before the first call when a provider has no
  price.
- **The check before planning looks for a key, not for a valid key.** A wrong
  or expired key is found by the first call that uses it, which can come after
  paid steps.
- **Schema support per provider is partly ukjent.** Claude 2.1.352 sends the
  schema unchanged as the input schema of a `StructuredOutput` tool
  (verified against a local stub). OpenAI accepts the review schema through
  Codex `--output-schema` (verified 2026-12-28 with real `gpt-5.3-codex`
  calls); Codex never gets the plan schemas, which use `minItems`. Gemini `responseJsonSchema` with `type: ["string", "null"]` and
  `additionalProperties` is ukjent. The zod check applies either way, so an
  unsupported keyword can cause a provider error, not an approval.
- **Immutability is checked on the net diff.** An intermediate commit may
  change an immutable file as long as a later commit restores it; every
  commit is still checked against the other path rules.
- **The hash chain is local.** It shows a changed, removed, inserted or
  reordered line. Someone who can write the audit directory can rewrite the
  whole tail with new hashes, or remove lines from the end, and the file
  still verifies. Compare `head` from `audit verify` with a copy kept
  elsewhere, or with the hashes the OTLP receiver got.
- **The OTLP export is best effort.** It speaks only `http/json`. Transient
  errors are retried within `OTEL_EXPORTER_OTLP_TIMEOUT`; after that the
  records are not sent again, and the audit file stays the source. A retry
  can deliver a record twice. The export sends the redacted events, with file
  paths, branch names, reasons and costs, to the receiver.
- **A secret finding leaves no file.** The branch is kept in the local
  repository only; deleting it there removes the evidence.
- **Gemini has no CLI version.** `provider_call.cliVersion` is `null` for
  Gemini, which is called through the SDK. The model name comes from the
  answer.
- The base-branch preflight cannot read ruleset bypass lists without admin
  access. A token whose owner is on a bypass list can still push to the base
  branch. The check runs once when a run starts.

- **`--unsafe-host` is not a sandbox.** It runs the agents as the
  orchestrator's OS user. The agent can then write to `.git`, to
  `~/.gitconfig` or to credential stores on disk, read `gh auth` files or SSH
  keys, and reach any host. Verification still runs `package.json` scripts
  the agent may have written. The config fingerprint, locked base and
  remote-base check stop the orchestrator from acting on what it changed;
  nothing stops the agent from using what it can read.
- **The provider key is visible to the agent.** In the container,
  `ANTHROPIC_API_KEY`/`CODEX_API_KEY` and the other provider variables are
  readable by every process the agent starts, including scripts it writes.
  The allowlist limits where they can be sent, but the provider hosts
  themselves are allowed. Use a key with a spending limit.
- **The agent can read the whole object store.** The shared Git directory is
  mounted read-only, so objects and refs from every branch in the local
  repository are readable, not only the base.
- **Codex cannot implement in the sandbox under Docker's default seccomp
  profile.** Codex starts every command and file change under its own Linux
  sandbox (bubblewrap), which needs a user namespace. The default profile
  blocks it. Verified 2026-12-28 with codex-cli 0.179.0 on Docker 29.10.2:
  two real calls (`gpt-5.3-codex`) ended with exit 0 and no changed file, and
  `codex sandbox` fails with `bwrap: No permissions to create a new
namespace`. `doctor` reports it as `sandbox.codexWriteBlocker`, and a run
  uses the next provider in `allowedImplementers`, or stops before planning
  when there is none. Codex still reviews: the diff is in the prompt. A seccomp
  profile that allows user namespaces and mounts makes `codex sandbox` work with
  the same dropped capabilities, but it widens the kernel surface the agent can
  reach, so it is not shipped. Whether it is enough on a host with AppArmor
  is ukjent.
- **`git add` runs repository filters.** The orchestrator's commit runs on
  the host and applies clean filters configured in the repository's own
  config (for example Git LFS) to files the agent marks in
  `.gitattributes`. The agent cannot define or change a filter: the config
  is read-only in the sandbox and fingerprinted before the commit.
- **Docker must run on the orchestrator's host.** The worktree is
  bind-mounted by path. A remote `DOCKER_HOST` mounts paths on the remote
  machine and is not supported.
- **DNS from the container is not verified.** The container uses Docker's
  embedded resolver. Whether it answers external names on an `--internal`
  network was not tested: the test host has no external DNS. Connections
  still have no route out except the proxy; DNS queries as an exfiltration
  channel are ukjent.
- **Only HTTPS through the proxy.** The proxy tunnels `CONNECT` only, so an
  `http://` `ANTHROPIC_BASE_URL` or registry does not work in the sandbox.
  In a test where every provider host was denied, Codex also tried
  `chatgpt.com`, `github.com` and `api.github.com`. With an API key it does not
  need them: real calls succeed with the default allowlist (2026-12-28).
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
- `pnpm audit` reports no known vulnerabilities, dev dependencies included
  (verified 2026-12-27). CI fails only on high or critical advisories in
  production dependencies (`pnpm audit --prod --audit-level=high`).
- Gemini is called over the network via `@google/genai` with no CLI sandbox;
  it is restricted to review roles and only ever receives diff text, never
  file-write access.
