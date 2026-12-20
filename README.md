[🇳🇴 Norsk](./README.no.md)

# nokto-agent-orchestrator

Orchestrates Claude Code, OpenAI Codex, and Google Gemini in a controlled delivery workflow for code changes submitted through pull requests.

Each task is planned, validated, implemented in an isolated Git worktree, reviewed independently, and verified against the task's own test commands. Changes are never merged automatically.

The system is built and used in production by [Nokto](https://nokto.no). Missing providers are reported as unavailable, failing tests stop the run when `testRequirements.mustPass` is true (the default), and model output that cannot be parsed is treated as an error.

## Workflow

1. **Planning**
   Claude creates an implementation plan with read-only access and without modifying files.

2. **Validation**
   The plan is checked using static controls for allowed paths, hard-blocked areas, protected files, and secrets. It can also be evaluated by a language model against custom quality profiles through `AGENT_PROFILE_FILES`.

3. **Isolation**
   A separate Git worktree is created from a new branch using the naming format `agent/<id>-<attempt>`. Agents never work directly in the main working copy.

4. **Implementation**
   Codex is the primary implementer. Claude is used when the Codex CLI is not installed; a Codex run that fails is not retried with Claude. Permitted implementation agents are controlled by `allowedImplementers` in the task contract.
   The implementer runs in the Docker sandbox (see [Security](#security)): only the worktree is writable, HOME is empty, Git metadata is read-only without remotes or credentials, and all network traffic goes through an egress proxy with a host allowlist. The agent does not commit. The orchestrator checks that the Git configuration is unchanged and then commits every change in the worktree with a fixed identity (`AGENT_COMMIT_NAME`/`AGENT_COMMIT_EMAIL`, default `nokto-agent`). `--unsafe-host` runs the implementer on the host without isolation and is audited.

5. **Code review**
   The diff is reviewed independently by the first available provider in the task's `reviewers` list — Claude by default, with Gemini (through the Google GenAI SDK) as fallback when the Claude CLI is unavailable. The reviewer receives the exact base-to-head diff that passed the scope guard and the secret scan, not the implementer's own summary. Review fails closed: output that cannot be parsed or has the wrong shape, an unknown severity, a `blocker` or `major` finding, or a failed diff read rejects the change. An empty diff or a diff over 100,000 characters is rejected, never truncated.

6. **Secondary review**
   An additional review is performed when Claude implemented the change, or when the primary review identified material findings. The provider is the first available in `secondaryReviewers` — Codex in a read-only sandbox by default, with Gemini as fallback when the Codex CLI is not installed. At least one review must come from a provider other than the implementer. If none does, the task fails before verification and nothing is pushed (`constraints.requireIndependentReview`, default `true`). Setting it to `false` lets the task continue and records `independent_review_waived` in the audit log.

7. **Verification**
   The commands in `testRequirements.commands` are executed in the worktree through an explicit command allowlist, in the same sandbox as the implementer. With `--unsafe-host` they run on the host with an allowlisted environment and an empty HOME.

8. **Correction**
   Verification failures and review findings are returned to the implementer as specific correction items.

9. **Re-review and verification**
   Steps 4–7 are repeated after corrections. The number of additional attempts is limited by `maxRetries`.

10. **Pull request**
    Every commit (patch, message and author) is scanned for secrets again, and so are the pull-request title, body and labels. Only then is the branch pushed and opened as a pull request with a complete report containing the implementation plan, review findings, and verification results. The change must be merged by a human.

State is stored atomically after each step and validated against a schema when it is loaded. `resume` reuses an approved plan and starts a new implementation attempt. It does not continue from the exact step where the run stopped, and the worktree of the interrupted attempt is not removed automatically (see [RUNBOOK.md](RUNBOOK.md)).

Each task id holds an exclusive lock while it runs, so the CLI and the MCP server never run the same task at the same time. A new `run` for a task id that already has stored state is rejected; use `resume`.

Before a real run, the base branch must require a pull request with at least one approval and must block force-push. The check reads GitHub rulesets and classic branch protection and fails closed when the protection cannot be read.

All events are stored in an append-only JSONL audit log. Secrets are redacted before they are written to the log.

## Security

See [SECURITY.md](SECURITY.md) for the reporting channel and known
limitations, and for how the scope and push guards work.

| Control                                                | Protection                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Argument-based process execution without `shell: true` | Prevents command injection structurally, without relying on text sanitization                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Binary allowlist                                       | Restricts the binaries the orchestrator itself runs (verification commands and Git). It does not restrict the agents, which run with their own tool permissions. Inline code is blocked (`node -e`/`-p`, `python3 -c`, scripts from stdin, `npx` without `--no`, `pnpm dlx`). Scripts in the worktree still run: isolation comes from the sandbox                                                                                                                                                                                                                                                                                                                                      |
| Git subcommand rules                                   | Blocks destructive or high-risk Git operations. In the repository root only read-only subcommands run; the orchestrator's own `worktree`, `branch` and `fetch` calls are marked explicitly                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Force-push blocking                                    | Rejects `--force` and `--force-with-lease`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Main branch protection                                 | Pushes only reach explicit branches under the agent prefix; `main`, `master`, `baseBranch` and `origin/HEAD` are blocked                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Base-branch preflight                                  | `run` and `resume` stop unless the base branch requires a pull request with at least one approval and blocks force-push. A missing token or unreadable protection fails closed. `--allow-unprotected-base` overrides and is recorded in the audit log                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Scope guard on the actual diff                         | Changed, deleted, renamed and untracked files, and every commit on its own, are checked before review and before push against the hard block, `allowedPaths`/`disallowedPaths`, protected files and `immutablePaths`                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Worktree requirement                                   | Rejects mutating Git operations outside an isolated worktree                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Sandbox (Docker)                                       | Implementer and verification run in one container per call: read-only root filesystem, empty tmpfs HOME, `--cap-drop ALL`, `no-new-privileges`, PID limit, the user's uid:gid. Only the worktree is writable; Git metadata is read-only with a sanitized config (no remotes, credentials, filters or includes). The container sits on an internal network whose only exit is an egress proxy that allows exact hosts: `api.anthropic.com`, `api.openai.com`, `registry.npmjs.org` and `AGENT_SANDBOX_ALLOW_HOSTS`. The agent gets only the provider keys; verification gets none. Missing Docker or image fails closed. `--unsafe-host` overrides and is audited as `sandbox_disabled` |
| Orchestrator commit                                    | The agent does not commit. The orchestrator commits the worktree with hooks off, no signing, no global config and a fixed identity, after checking that the Git configuration is unchanged. Scope guard, secret scan, review and push see the same commit                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Secret scanning                                        | Scans the plan, every commit before review and again before push (patch, message, author), and the pull-request text. A hit fails the task and keeps the branch locally in quarantine. Detects the 11 formats in `tests/security/secretScan.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Audit-log redaction                                    | Removes secrets before events are stored                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Codex sandbox hard block                               | Rejects the Codex `danger-full-access` configuration during loading, regardless of environment variables                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Runtime environment verification                       | `doctor` checks the actual binaries and never assumes that a provider or dependency is available. It also reports whether the installed `claude` and `codex` versions are the contract-tested ones, and whether Docker, the sandbox image and the CLIs inside it are available                                                                                                                                                                                                                                                                                                                                                                                                         |
| Process control                                        | Claude, Codex and verification commands run in their own process group. A timeout sends SIGTERM to the group, then SIGKILL after 5 seconds, so child processes do not survive. In the sandbox the container is removed after every call, also on timeout                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Task state integrity                                   | Task ids are validated before they become file paths, stored state is schema-validated, one lock per task, and dry-run writes to a separate namespace                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

Known gaps are written as expected-failing tests (`it.fails`) in `tests/security/knownGaps.test.ts` and `tests/orchestrator/knownGaps.test.ts`. Each test names the finding and the roadmap item that closes it. When a gap is closed, its test starts failing and must be moved to a regular test.

The following Git operations are always blocked:

```text
git reset
git clean
git filter-branch
git filter-repo
git checkout -- <path>
```

Allowed binaries include:

```text
git
pnpm
npm
npx
node
tsc
vitest
eslint
prettier
python3
pytest
```

## Requirements

- Node.js 20 or later
- pnpm 9
- [`claude` CLI](https://docs.claude.com/claude-code), installed and authenticated on the host for planning and code review
- [`codex` CLI](https://developers.openai.com/codex), installed on the host for secondary review
- Docker, with the daemon on the same host as the orchestrator, and the sandbox image with `claude` and `codex` for implementation and verification:
  ```bash
  docker build -t nokto-agent-sandbox:latest sandbox/
  ```
  In the sandbox the CLIs authenticate through environment variables only: `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) for Claude, `CODEX_API_KEY` or `OPENAI_API_KEY` for Codex. `~/.claude` and `~/.codex` on the host are not mounted. Without Docker, `run`, `resume` and `verify` need `--unsafe-host`
- `GEMINI_API_KEY` if Google Gemini should be available for code review and secondary review — called directly through the official [Google GenAI SDK](https://github.com/googleapis/js-genai) (`@google/genai`), with the model configurable through `GEMINI_MODEL` (default `gemini-3.5-flash`)
- `GITHUB_TOKEN` for `run` and `resume`: it is used to verify the base-branch protection (read access to the repository; classic branch protection also needs Administration: read) and to create pull requests. Without it, `run` stops unless `--allow-unprotected-base` is given

Codex is optional. Claude can be used as the only implementer by specifying:

```yaml
allowedImplementers:
  - claude
```

Gemini is intentionally never used as an implementer: it is called through the API without a CLI sandbox and structurally cannot modify files. It participates in the review roles, where it only ever receives the diff text.

Sandbox settings:

| Variable                                   | Purpose                                                                                      |
| ------------------------------------------ | -------------------------------------------------------------------------------------------- |
| `AGENT_SANDBOX_IMAGE`                      | Image for implementer, verification and egress proxy, default `nokto-agent-sandbox:latest`   |
| `AGENT_SANDBOX_ALLOW_HOSTS`                | Extra exact hosts, comma separated (`host` = port 443, or `host:port`); no wildcards         |
| `AGENT_SANDBOX_EGRESS_UPSTREAM`            | Corporate proxy the egress proxy chains to (`http://host:port`)                              |
| `AGENT_SANDBOX_DOCKER_BIN`                 | Docker CLI, default `docker`                                                                 |
| `AGENT_SANDBOX_USER`                       | `uid:gid` in the container, default the orchestrator's own (`0:0` with rootless Docker)      |
| `AGENT_SANDBOX_PIDS_LIMIT`                 | PID limit per container, default 1024                                                        |
| `AGENT_COMMIT_NAME` / `AGENT_COMMIT_EMAIL` | Identity of the orchestrator's commit, default `nokto-agent` / `nokto-agent@noreply.invalid` |

Check which providers, binaries and sandbox components are actually available in the environment:

```bash
nokto-agent doctor
```

`doctor` checks the real binaries and reports missing dependencies without assuming availability.

## Installation

### Local development

```bash
pnpm install
cp .env.example .env
pnpm run build
```

`.env.example` contains safe default values.

### Installation from GitHub with npm

```bash
npm install github:noktohq/nokto-agent-orchestrator
```

The `prepare` script builds the package automatically when installed directly from Git.

### Installation from GitHub with pnpm

```bash
pnpm add github:noktohq/nokto-agent-orchestrator
```

pnpm blocks build scripts for Git dependencies by default. This is a pnpm security measure and must be approved explicitly.

Add the package to `pnpm-workspace.yaml`:

```yaml
onlyBuiltDependencies:
  - nokto-agent-orchestrator
```

Then approve the build script:

```bash
pnpm approve-builds
```

The repository is public on GitHub. The `"private": true` setting in `package.json` only prevents accidental publication to npm and does not affect the repository's visibility.

## CLI

```bash
nokto-agent doctor
nokto-agent doctor --base-branch main
nokto-agent plan --task tasks/example.yaml
nokto-agent dry-run --task tasks/example.yaml
nokto-agent run --task tasks/example.yaml
nokto-agent run --task tasks/example.yaml --allow-unprotected-base
nokto-agent run --task tasks/example.yaml --unsafe-host
nokto-agent status
nokto-agent status --task-id <id>
nokto-agent resume --task-id <id>
nokto-agent cancel --task-id <id>
nokto-agent review --task <file> --worktree <dir>
nokto-agent verify --task <file> --worktree <dir>
```

The commands are used as follows:

| Command                         | Purpose                                                                                                                                                                                                            |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `doctor`                        | Checks which providers, binaries and sandbox components are available                                                                                                                                              |
| `doctor --base-branch <branch>` | Also checks the base branch protection; exits with code 1 when it does not meet the requirements                                                                                                                   |
| `plan`                          | Creates an implementation plan without modifying files                                                                                                                                                             |
| `dry-run`                       | Plans, validates, and creates a worktree without implementation or pull-request creation. State goes to `<stateDir>/dry-run` and never overwrites the state of a real run                                          |
| `run`                           | Runs the complete delivery workflow. `--allow-unprotected-base` skips the base-branch requirement and is audited. `--unsafe-host` runs implementer and verification on the host without the sandbox and is audited |
| `status`                        | Displays all stored tasks                                                                                                                                                                                          |
| `status --task-id <id>`         | Displays the complete history of one task                                                                                                                                                                          |
| `resume`                        | Resumes an interrupted task. Takes the same flags as `run`                                                                                                                                                         |
| `cancel`                        | Cancels an active task                                                                                                                                                                                             |
| `review`                        | Performs a standalone code review                                                                                                                                                                                  |
| `verify`                        | Performs standalone verification in the sandbox (`--unsafe-host`: on the host)                                                                                                                                     |

Run the CLI directly from the source code during development:

```bash
pnpm run cli -- <command>
```

## MCP server

The following seven operations are exposed as MCP tools over stdio:

```text
agent_doctor
agent_plan_task
agent_run_task
agent_review_task
agent_get_status
agent_resume_task
agent_cancel_task
```

`agent_run_task` and `agent_resume_task` accept `allowUnprotectedBase` and `unsafeHost`, and `agent_doctor` accepts `baseBranch`, with the same meaning as the CLI flags. `agent_doctor` returns `{ providers, sandbox }`.

Start the built MCP server with:

```bash
node dist/mcp/server.js
```

Start the MCP server directly from the source code during development:

```bash
pnpm run mcp
```

## Task contract

Tasks are defined as YAML or JSON files and validated against a strict Zod schema in `src/types.ts`.

See `tasks/example.yaml` for a complete example.

| Field                                  | Purpose                                                                               |
| -------------------------------------- | ------------------------------------------------------------------------------------- |
| `scope.allowedPaths`                   | Glob patterns for files and directories agents are permitted to modify                |
| `scope.disallowedPaths`                | Glob patterns for files and directories that are always blocked                       |
| `scope.allowProtectedPaths`            | Exact relative paths of protected files the task may change (no globs)                |
| `scope.immutablePaths`                 | Globs for existing files that must not be changed, deleted or chmod-ed                |
| `acceptanceCriteria`                   | Requirements used to evaluate the implementation plan, review, and result             |
| `testRequirements.commands`            | Commands executed through the allowlist during verification                           |
| `constraints.maxRetries`               | Maximum number of correction attempts                                                 |
| `constraints.timeoutMinutes`           | Currently used only as the timeout per verification command (minimum 60 s)            |
| `constraints.allowedImplementers`      | Implementation agents that may be used                                                |
| `constraints.reviewers`                | Review providers in order of preference (`claude`, `gemini`)                          |
| `constraints.secondaryReviewers`       | Secondary-review providers in order of preference (`codex`, `gemini`)                 |
| `constraints.requireIndependentReview` | Fail when no review comes from another provider than the implementer (default `true`) |
| `git.baseBranch`                       | Branch from which the worktree is created                                             |
| `git.branchPrefix`                     | Prefix used for task branches                                                         |

Plans outside the permitted scope are rejected. The same path policy is enforced on the implementer's actual diff after every attempt and again right before push; a breach fails the task and nothing is pushed.

The path policy has three levels. Hard-blocked paths (CI configuration, agent instructions and configuration, IDE and dev-container settings, Git hooks, package-manager configuration, secret-scanner configuration, key and secret files, and Git metadata) cannot be opened by any contract field. Protected files (package manifests and lockfiles, build, test and lint configuration, Dockerfiles and compose files) are blocked unless the exact path is listed in `scope.allowProtectedPaths`. Files matching `scope.immutablePaths` that exist on the base branch must be unchanged in the net diff; new files are allowed.

## Testing

Run the checks separately:

```bash
pnpm run lint
pnpm run format:check
pnpm run typecheck
pnpm run test
pnpm run build
```

Run the complete validation chain:

```bash
pnpm run lint && pnpm run format:check && pnpm run typecheck && pnpm run test && pnpm run build
```

The suite has 400 tests in 34 files: 378 pass, 5 are expected failures that document known gaps (`it.fails`), and 17 are skipped because they need real provider binaries, paid calls or Docker.

The worktree-isolation and verification tests use real Git repositories in temporary directories, not mocks.

Provider adapters are tested with mocked process execution, and the Gemini adapter with a mocked SDK. The standard test suite therefore performs no paid API calls and requires no API keys.

A real integration test against `claude -p` is available through explicit opt-in:

```bash
RUN_LIVE_PROVIDER_TESTS=1
```

The CLI contract test runs the orchestrator's exact argv against the installed `claude` and `codex` binaries. It makes no paid calls: Claude is pointed at a local stub server and Codex stops at authentication. Argument errors fail the test.

```bash
NOKTO_CLI_CONTRACT=1 pnpm exec vitest run tests/contract
```

The tested versions are pinned in `src/providers/cliVersions.ts` (claude 2.1.352, codex 0.179.0). `doctor` warns when the installed version differs. `sandbox/Dockerfile` installs the same versions; `tests/sandbox/dockerfile.test.ts` checks it.

The sandbox acceptance tests run against real Docker: host credentials are invisible, unlisted hosts and ports are refused, an allowed host is reachable only through the proxy, `AWS_*`, `DATABASE_URL` and `*_API_KEY` are absent, Git can neither commit nor push, and only the worktree is writable:

```bash
docker build -t nokto-agent-sandbox:latest sandbox/
NOKTO_SANDBOX_DOCKER=1 pnpm exec vitest run tests/sandbox
```

## Evidence

Directly observed by running the commands below against this repository:

| Check                                             | Result                                                      |
| ------------------------------------------------- | ----------------------------------------------------------- |
| `pnpm run lint`                                   | Clean (ESLint)                                              |
| `pnpm run format:check`                           | Clean (Prettier)                                            |
| `pnpm run typecheck`                              | Clean (`tsc --noEmit`)                                      |
| `pnpm run test`                                   | 378 passed, 5 expected failures, 17 skipped (34 test files) |
| CLI contract test (claude 2.1.352, codex 0.179.0) | 8 passed                                                    |
| Sandbox acceptance (Docker 29.9.3)                | 8 passed                                                    |
| `pnpm run build`                                  | Succeeds                                                    |
| `pnpm audit --prod --audit-level=high`            | No known vulnerabilities (see [SECURITY.md](SECURITY.md))   |

CI (`.github/workflows/ci.yml`) runs four jobs on every push to `main` and
every pull request: `validate` (lint, format check, typecheck, test, build),
`cli-contract` (installs the pinned `claude` and `codex` versions and runs the
CLI contract test), `sandbox` (builds `sandbox/Dockerfile`, starts both CLIs
under the container limits and runs the sandbox acceptance tests) and
`security` (`pnpm audit --prod --audit-level=high`, then `gitleaks` secret
scanning over the diff).

## Reproducible testing

Everything below runs offline from a fresh clone — no provider binaries, no API keys, and no paid calls:

```bash
git clone https://github.com/noktohq/nokto-agent-orchestrator.git
cd nokto-agent-orchestrator
pnpm install
pnpm run lint
pnpm run format:check
pnpm run typecheck
pnpm test
pnpm run build
```

`pnpm test` runs the vitest suite. All provider adapters — Claude, Codex, and Gemini — are tested against mocks, so the suite passes without any provider installed or any key set.

Check which providers are actually available in your environment:

```bash
pnpm run cli -- doctor
```

Each provider is reported independently and the orchestrator only uses what `doctor` finds. To run the example task with only some providers available:

- The minimum for `run` is the `claude` CLI on the host (planning and primary review) and the sandbox image with `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` set (implementation). Without Docker, `--unsafe-host` runs the implementer on the host instead.
- With `claude` plus `GEMINI_API_KEY`, Gemini performs the secondary review that would otherwise require the `codex` CLI.
- `run` needs `GITHUB_TOKEN` to verify the base-branch protection. Without a token, `run` stops before planning. With `--allow-unprotected-base`, the run continues, pull-request creation is skipped (never simulated), and the run ends in phase `completed` instead of `pr_created`.

```bash
export GEMINI_API_KEY=...              # from Google AI Studio — never commit it
export GEMINI_MODEL=gemini-3.5-flash   # optional, this is the default
pnpm run cli -- run --task tasks/example.yaml
```

Environment variables for the Gemini provider:

| Variable                   | Purpose                                                                        |
| -------------------------- | ------------------------------------------------------------------------------ |
| `GEMINI_API_KEY`           | Enables the Gemini provider (code review and secondary review)                 |
| `GEMINI_MODEL`             | Gemini model id, default `gemini-3.5-flash` — exact model ids change over time |
| `AGENT_GEMINI_TIMEOUT_SEC` | Timeout in seconds per Gemini call, default 600                                |

## Cost control

Every call to `claude -p`, `codex exec`, and the Gemini API is a real invocation that may incur costs.

The following settings limit resource usage:

- `AGENT_CLAUDE_MAX_BUDGET_USD` is passed to `claude --max-budget-usd` and limits each Claude invocation. The total cost of a task is not limited.
- `constraints.maxRetries` limits the number of implementation attempts.
- `AGENT_CLAUDE_TIMEOUT_SEC` (default 900), `AGENT_CODEX_TIMEOUT_SEC` (default 1800) and `AGENT_GEMINI_TIMEOUT_SEC` (default 600) limit each provider call.
- `constraints.timeoutMinutes` is currently used only as the timeout for each verification command (minimum 60 seconds). The total runtime of a task is not enforced.

The Claude CLI reports `total_cost_usd`. The orchestrator parses the value but does not yet store it in the task state or the audit log. Codex and Gemini cost is not measured.

## Operations

See [RUNBOOK.md](RUNBOOK.md) for:

- health checks
- common failures
- troubleshooting
- cancellation
- cleanup
- incident handling

## License

MIT © 2026 Nokto — [nokto.no](https://nokto.no)
