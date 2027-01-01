[🇳🇴 Norsk](./README.no.md)

# nokto-agent-orchestrator

**AI writes the code. A person decides.**

[![CI](https://github.com/noktohq/nokto-agent-orchestrator/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/noktohq/nokto-agent-orchestrator/actions/workflows/ci.yml)

Orchestrates Claude Code, OpenAI Codex, and Google Gemini in a controlled delivery workflow for code changes submitted through pull requests.

Each task is planned, validated, implemented in an isolated Git worktree, reviewed independently, and verified against the task's own test commands. Changes are never merged automatically.

Missing providers are reported as unavailable, failing tests stop the run when `testRequirements.mustPass` is true (the default), and model output that cannot be parsed is treated as an error.

## Guarantees and non-guarantees

Each guarantee names the tests that prove it. CI runs them on every pull request and every push to `main`, and fails when the test counts in this README differ from the run (`scripts/testCounts.ts`).

| Guarantee                                                                                                                                                                                    | Proven by                                                                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pushes reach only branches under the agent prefix, never `main`, `master`, the base branch or the repository's default branch, and never with force                                          | [allowlist](tests/security/allowlist.test.ts), [push policy](tests/security/pushPolicy.test.ts)                                                                     |
| `run` and `resume` stop before planning unless the base branch requires a pull request with an approval and blocks force-push. A missing token or unreadable protection fails closed         | [base protection](tests/security/baseProtection.test.ts), [pipeline](tests/orchestrator/pipeline.test.ts)                                                           |
| A task that cannot get an implementer and an independent review stops before the first model call                                                                                            | [readiness](tests/orchestrator/readiness.test.ts), [full run in Docker](tests/sandbox/pipeline.integration.test.ts)                                                 |
| A queue runs one task at a time with one shared cost limit, and gives each task its own branch and pull request                                                                              | [queue](tests/orchestrator/queue.test.ts), [CLI](tests/cli.test.ts)                                                                                                 |
| Only files within the contract's scope reach a pull request. Every commit and the working tree are checked before review and again before push                                               | [scope](tests/security/scope.test.ts), [scope with git](tests/security/scope.git.test.ts), [push against a local remote](tests/orchestrator/pr.integration.test.ts) |
| The pushed commit is exactly the one that was checked. A change after the check, a changed Git config or a base missing from the remote stops the push                                       | [push against a local remote](tests/orchestrator/pr.integration.test.ts), [Git integrity](tests/security/gitIntegrity.test.ts)                                      |
| Text that matches a known secret format in the plan, a commit (patch, message, author) or the pull-request text stops the task before push                                                   | [secret scan](tests/security/secretScan.test.ts), [gitleaks layer](tests/security/gitleaks.test.ts), [pull request](tests/orchestrator/pr.test.ts)                  |
| Agents run in a container without host credentials or the orchestrator's environment, reach only allowlisted hosts through the egress proxy, and cannot commit or push                       | [Docker integration](tests/sandbox/docker.integration.test.ts), [egress proxy](tests/sandbox/egressProxy.test.ts), [environment](tests/sandbox/env.test.ts)         |
| Without Docker, a task stops unless `--unsafe-host` is given, and that choice is audited                                                                                                     | [runner](tests/sandbox/runner.test.ts)                                                                                                                              |
| Verification runs only binaries on the allowlist, with an allowlisted environment and without the orchestrator's secrets                                                                     | [verifier](tests/orchestrator/verifier.test.ts), [allowlist](tests/security/allowlist.test.ts)                                                                      |
| A review approves only with valid structured output. A critical or major finding blocks; a missing, malformed or ambiguous answer rejects                                                    | [reviewer](tests/orchestrator/reviewer.test.ts), [structured output](tests/providers/provider.test.ts)                                                              |
| When the implementer also reviews, an independent secondary review is required. Without an available reviewer the task stops; it is never approved by default                                | [secondary review](tests/orchestrator/secondaryReviewer.test.ts), [pipeline](tests/orchestrator/pipeline.test.ts)                                                   |
| The task deadline and `cancel` stop the running call and its whole process group. A spent budget stops the next model call                                                                   | [model calls](tests/orchestrator/modelCall.test.ts), [process control](tests/providers/exec.test.ts), [resume and cancel](tests/orchestrator/resume.test.ts)        |
| `resume` continues from the stored step. An interrupted attempt does not use up an implementation attempt                                                                                    | [resume and cancel](tests/orchestrator/resume.test.ts)                                                                                                              |
| `doctor` reports what it finds and assumes nothing. GitHub counts as available only with `GITHUB_TOKEN`                                                                                      | [doctor](tests/integration/providers.integration.test.ts)                                                                                                           |
| The orchestrator works only in a repository it was pointed to. Without `AGENT_ORCH_REPO_ROOT` every command stops                                                                            | [config](tests/config.test.ts)                                                                                                                                      |
| Every audit line carries `seq`, `prevHash` and `hash` (a SHA-256 chain). `audit verify` finds a changed, removed, inserted or reordered line and exits with code 1                           | [audit chain](tests/audit.test.ts)                                                                                                                                  |
| After a scope violation or a moved branch, the attempt's commits are saved as a verifiable `git bundle` in quarantine before the branch is deleted, and the event is in the chain            | [quarantine with Git](tests/orchestrator/quarantine.integration.test.ts), [bundle](tests/security/quarantine.test.ts)                                               |
| Every model call is audited as `provider_call` with role, provider, model and the CLI version that ran it                                                                                    | [model calls](tests/orchestrator/modelCall.test.ts)                                                                                                                 |
| With `OTEL_EXPORTER_OTLP_ENDPOINT` set, every audit line is exported as an OTLP log record with its hash, and every model call as a span. A receiver that fails stops nothing and is audited | [OTLP](tests/telemetry/otlp.test.ts), [pipeline](tests/orchestrator/quarantine.integration.test.ts)                                                                 |

Not guaranteed:

- **That the change is correct.** Passing verification proves only what the task's own test commands cover. Reviews are model judgements.
- **That every secret is found.** Both scan layers know only their rules. A secret in an unknown format, or split across lines or files, passes.
- **That nothing leaves through allowed hosts.** The provider key is readable by the agent, and the provider APIs are on the allowlist. DNS from the container as a channel is ukjent.
- **A complete cost limit.** Codex and Gemini calls count against the budget only when you set their price, and then as an estimate. A call stopped by timeout, deadline or cancellation is counted, but its cost is ukjent unless the provider managed to report it. `unpricedCalls` shows how many calls lack a complete cost.
- **A tamper-proof audit log.** The hash chain shows a changed, removed, inserted or reordered line. Someone with write access to the audit directory can still rewrite the whole tail with new hashes, or cut lines off the end. Only a copy outside the machine shows that: the OTLP export, or the `head` from `audit verify` stored elsewhere.
- **Isolation with `--unsafe-host`.** The agents then run as the orchestrator's OS user with its files and network.
- **Behaviour against real models.** The suite runs against mocks, stubs and the real CLIs without credentials. One small task has gone from contract to pull request with real Claude and Codex calls ([run on 29 December 2026](https://github.com/noktohq/nokto-agent-orchestrator/actions/runs/52441388825)). That does not show how the models handle larger tasks. The scope guard has only been triggered by fake agents: in the same run Claude stayed within scope on its own.

See [SECURITY.md](SECURITY.md#known-limitations) for the full list.

## Workflow

1. **Planning**
   Claude creates an implementation plan in the Docker sandbox, with the repository root mounted read-only, in plan mode and with only the `Read`, `Glob` and `Grep` tools. The answer must follow a JSON schema (`claude --json-schema`) and is validated with zod: a plan with wrong types or no steps is rejected.

2. **Validation**
   The plan is checked using static controls for allowed paths, hard-blocked areas, protected files, and secrets. It can also be evaluated by a language model against custom quality profiles through `AGENT_PROFILE_FILES`, in the sandbox like planning. A plan is never approved without a valid answer.

3. **Isolation**
   A separate Git worktree is created from a new branch using the naming format `agent/<id>-<attempt>`. Agents never work directly in the main working copy.

4. **Implementation**
   The first provider in `allowedImplementers` (default `codex`, then `claude`) that can be used in the sandbox is used. A provider that is not installed in the image, has no key in the environment or cannot change files there is skipped and recorded as `implementer_unavailable`. That applies to Codex under Docker's default seccomp profile, so Claude implements and Codex reviews. Before the paid planning calls, `run` checks that the task can reach a pull request with the providers that are available: planning, an implementer, a primary review and an independent review. Otherwise it stops as `provider_unavailable`; a run that fails is a failed attempt and is not retried with another provider. The prompt goes to the CLI on stdin, never as an argument.
   The implementer runs in the Docker sandbox (see [Security](#security)): only the worktree is writable, HOME is empty, Git metadata is read-only without remotes or credentials, and all network traffic goes through an egress proxy with a host allowlist. The agent does not commit. The orchestrator checks that the Git configuration is unchanged and then commits every change in the worktree with a fixed identity (`AGENT_COMMIT_NAME`/`AGENT_COMMIT_EMAIL`, default `nokto-agent`). `--unsafe-host` runs the agents on the host without isolation and is audited.

5. **Code review**
   The diff is reviewed independently by the first available provider in the task's `reviewers` list — Claude by default, with Gemini (through the Google GenAI SDK) as fallback when the Claude CLI is unavailable. Claude and Codex review in the sandbox with the worktree mounted read-only; Gemini only receives the diff text. The reviewer receives the exact base-to-head diff that passed the scope guard and the secret scan, not the implementer's own summary. The answer must follow a JSON schema and is validated with zod. Review fails closed: a `blocker` or `major` finding, an unknown severity (treated as `blocker`), or a failed diff read rejects the change. An empty diff or a diff over 100,000 characters is rejected, never truncated. A failed call or an answer with the wrong shape never approves: the step is retried (`AGENT_STEP_RETRIES`, default 1), and then the task stops as `provider_error` and can be resumed.

6. **Secondary review**
   An additional review is performed when the implementer is also in the `reviewers` list (it may have reviewed its own change), or when the primary review found a `major` finding. The provider is the first available in `secondaryReviewers` — Codex in a read-only sandbox by default, with Gemini as fallback when the Codex CLI is not installed. At least one review must come from a provider other than the implementer. If none does, the task fails before verification and nothing is pushed (`constraints.requireIndependentReview`, default `true`). Setting it to `false` lets the task continue and records `independent_review_waived` in the audit log.

7. **Verification**
   The commands in `testRequirements.commands` are executed in the worktree through an explicit command allowlist, in the same sandbox as the implementer. With `--unsafe-host` they run on the host with an allowlisted environment and an empty HOME.

8. **Correction**
   Verification failures and review findings are returned to the implementer as specific correction items.

9. **Re-review and verification**
   Steps 4–7 are repeated after corrections. The number of additional attempts is limited by `maxRetries`.

10. **Pull request**
    Every commit (patch, message and author) is scanned for secrets again, and so are the pull-request title, body and labels. Only then is the branch pushed and opened as a pull request with a complete report containing the implementation plan, review findings, and verification results. The change must be merged by a human.

State is stored atomically after each step and validated against a schema when it is loaded. `resume` continues from the stored step. An approved plan is reused. An attempt with an orchestrator commit continues after its last completed step (`committed`, `reviewed`, `verified`), in its existing worktree or in a new worktree attached to its branch. The worktree and branch must still point at that commit; otherwise the task stops. The scope guard and the secret scan always run again. An attempt without a commit is cleaned up (worktree and branch) and does not count against `maxRetries`. A failed task can be resumed when its failure kind is resumable (see [Failure kinds](#failure-kinds)).

`constraints.timeoutMinutes` is the deadline for each run, from start or resume to pull request, `constraints.maxTotalMinutes` limits the total running time across runs, and `constraints.maxCostUsd` is the budget for the task's model cost. `cancel`, the deadline and the budget stop the running step: the agent process group or the container is stopped.

Each task id holds an exclusive lock while it runs, so the CLI and the MCP server never run the same task at the same time. A new `run` for a task id that already has stored state is rejected; use `resume`.

Before a real run, the base branch must require a pull request with at least one approval and must block force-push. The check reads GitHub rulesets and classic branch protection and fails closed when the protection cannot be read.

All events are stored in an append-only JSONL audit log, `<auditDir>/<id>.jsonl`. Secrets are redacted before they are written to the log. Each line carries `seq` (its line number from 0), `prevHash` (the previous line's `hash`, 64 zeros on the first line) and `hash` (SHA-256 of the line without `hash`); `nokto-agent audit verify` checks the chain. Every model call is recorded as `provider_call` with role, provider, model, CLI version (`null` for Gemini, which has no CLI), duration, tokens and cost when the provider reports them. With `OTEL_EXPORTER_OTLP_ENDPOINT` set, the events are also exported over OTLP/HTTP (see [Audit and telemetry settings](#audit-and-telemetry-settings)).

When the scope guard, the Git integrity check or a moved branch stops an attempt, its commits from the base are first written to a `git bundle` in `<auditDir>/quarantine` (`AGENT_ORCH_QUARANTINE_DIR`), and the `quarantine_bundle` event records the path, SHA-256, branch, head and base. Only then is the branch deleted. If the bundle cannot be written, the branch is kept locally (`quarantine_bundle_failed`). A secret finding is never written to a file: the branch is kept locally in quarantine.

### Task queue

`run-queue` runs several contracts one after another, in the given order. Each task goes through the same workflow as `run`, with its own sandbox, audit log, branch and pull request. Nothing is merged.

```bash
nokto-agent run-queue --max-cost-usd 10 --tasks tasks/a.yaml tasks/b.yaml tasks/c.yaml
```

- All contracts are read and checked before the first task starts. An invalid file or two contracts with the same id stop the queue.
- `--max-cost-usd` is one limit for the whole queue, on top of each task's `constraints.maxCostUsd`. A task gets what is left, and so does each Claude call (`--max-budget-usd`). When the limit is reached, the running task stops as `run_budget_exceeded`, which is resumable, and the rest are not started. The limit has the same gaps as `maxCostUsd` (see [Cost control](#cost-control)); the queue warns about them before the first call. It counts from zero each time you run the command.
- A task that fails does not stop the others, unless `--stop-on-failure` is given. The queue also stops when the sandbox cannot start.
- Run the same command again to continue: tasks with a pull request are skipped, and stopped tasks continue from their stored step. A task that failed with a final kind needs a new id. A contract that was changed after its task started is rejected.
- Progress goes to stderr and a JSON report to stdout, with outcome, pull request, failure and cost per task. The exit code is 0 only when every task has a pull request. The queue has its own hash-chained audit log in `<auditDir>/queue`.
- Every task starts from the base branch. A task cannot build on the change of another task until you have merged it.

### Failure kinds

A stopped task stores `failure: { kind, reason, at }`. `status` shows it with `resumable`.

| Kind                   | Cause                                                                         | Resumable | Counts against `maxRetries` |
| ---------------------- | ----------------------------------------------------------------------------- | --------- | --------------------------- |
| `impl_failed`          | The implementer finished without success                                      | No        | Yes                         |
| `review_rejected`      | Review or secondary review rejected the change                                | No        | Yes                         |
| `verify_failed`        | A verification command failed                                                 | No        | Yes                         |
| `provider_unavailable` | No permitted provider can be started                                          | Yes       | No                          |
| `provider_error`       | A provider call failed or returned output with the wrong shape, after retries | Yes       | No                          |
| `infra`                | Worktree, Git or other infrastructure failed                                  | Yes       | No                          |
| `deadline_exceeded`    | `timeoutMinutes` passed                                                       | Yes       | No                          |
| `budget_exceeded`      | `maxCostUsd` or `maxTotalMinutes` reached                                     | No        | No                          |
| `run_budget_exceeded`  | The queue's shared cost limit (`run-queue --max-cost-usd`) reached            | Yes       | No                          |
| `cancelled`            | `cancel`                                                                      | No        | No                          |
| `policy_violation`     | Scope guard, secret gate, Git integrity, moved branch, no independent review  | No        | No                          |
| `plan_rejected`        | Plan validation rejected the plan                                             | No        | No                          |

The first three are attempt failures: the next attempt gets the reason as feedback, and the task fails with the last one when `maxRetries` is used up. An attempt stopped by a resumable failure keeps its branch when it has a commit and continues from the stored step on `resume`; without a commit it is marked `interrupted` and does not count.

## Security

See [SECURITY.md](SECURITY.md) for the reporting channel and known
limitations, and for how the scope and push guards work.

| Control                                                | Protection                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Argument-based process execution without `shell: true` | Prevents command injection structurally, without relying on text sanitization                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Binary allowlist                                       | Restricts the binaries the orchestrator itself runs (verification commands and Git). It does not restrict the agents, which run with their own tool permissions. Inline code is blocked (`node -e`/`-p`, `python3 -c`, scripts from stdin, `npx` without `--no`, `pnpm dlx`). Scripts in the worktree still run: isolation comes from the sandbox                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Git subcommand rules                                   | Blocks destructive or high-risk Git operations. In the repository root only read-only subcommands run; the orchestrator's own `worktree`, `branch`, `fetch` and quarantine `bundle create` calls are marked explicitly                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Force-push blocking                                    | Rejects `--force` and `--force-with-lease`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Main branch protection                                 | Pushes only reach explicit branches under the agent prefix; `main`, `master`, `baseBranch` and `origin/HEAD` are blocked                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Base-branch preflight                                  | `run` and `resume` stop unless the base branch requires a pull request with at least one approval and blocks force-push. A missing token or unreadable protection fails closed. `--allow-unprotected-base` overrides and is recorded in the audit log                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Scope guard on the actual diff                         | Changed, deleted, renamed and untracked files, and every commit on its own, are checked before review and before push against the hard block, `allowedPaths`/`disallowedPaths`, protected files and `immutablePaths`. A violation saves the commits as a `git bundle` in quarantine before the branch is deleted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Worktree requirement                                   | Rejects mutating Git operations outside an isolated worktree                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Sandbox (Docker)                                       | All agent roles (planning, validation, implementation, review, secondary review) and verification run in one container per call. Planning and review mount their working directory read-only: read-only root filesystem, empty tmpfs HOME, `--cap-drop ALL`, `no-new-privileges`, PID limit, the user's uid:gid. Only the worktree is writable; Git metadata is read-only with a sanitized config (no remotes, credentials, filters or includes). The container sits on an internal network whose only exit is an egress proxy that allows exact hosts: `api.anthropic.com`, `api.openai.com`, `registry.npmjs.org` and `AGENT_SANDBOX_ALLOW_HOSTS`. The agent gets only the provider keys; verification gets none. Missing Docker or image fails closed. `--unsafe-host` overrides and is audited as `sandbox_disabled` |
| Orchestrator commit                                    | The agent does not commit. The orchestrator commits the worktree with hooks off, no signing, no global config and a fixed identity, after checking that the Git configuration is unchanged. Scope guard, secret scan, review and push see the same commit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Secret scanning                                        | Scans the plan, every commit before review and again before push (patch, message, author), and the pull-request text. A hit fails the task and keeps the branch locally in quarantine. Two layers on the commits: the orchestrator's own patterns (the 11 formats in `tests/security/secretScan.test.ts`) and gitleaks with its default rules, the repository's own gitleaks configuration ignored, and `gitleaks:allow` comments ignored (`AGENT_GITLEAKS`)                                                                                                                                                                                                                                                                                                                                                             |
| Audit log                                              | Removes secrets before events are stored. Each line is chained to the previous one with SHA-256 (`seq`, `prevHash`, `hash`) and checked by `audit verify`. Optional export over OTLP/HTTP                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Codex sandbox hard block                               | Rejects the Codex `danger-full-access` configuration during loading, regardless of environment variables                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Runtime environment verification                       | `doctor` checks the actual binaries and never assumes that a provider or dependency is available. It also reports whether the installed `claude` and `codex` versions are the contract-tested ones, and whether Docker, the sandbox image and the CLIs inside it are available                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Process control                                        | Claude, Codex and verification commands run in their own process group. A timeout, `cancel` or the task deadline sends SIGTERM to the group, then SIGKILL after 5 seconds, so child processes do not survive. In the sandbox the container is removed after every call, also on timeout and cancellation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Task state integrity                                   | Task ids are validated before they become file paths, stored state is schema-validated, one lock per task, and dry-run writes to a separate namespace                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

The gaps from the December 2026 audit were written as expected-failing tests (`it.fails`). All of them are closed and run as regular tests: A3–A6 in `tests/orchestrator/resume.test.ts` and F12 in `tests/orchestrator/planner.test.ts`. Each test names the finding and the roadmap item that closed it.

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

- Node.js 22.13 or later
- pnpm 9
- `AGENT_ORCH_REPO_ROOT`: the root of the Git repository the orchestrator works in. A relative path is resolved from the working directory. There is no default: without it every command stops, `doctor` included
- Docker, with the daemon on the same host as the orchestrator, and the sandbox image with [`claude`](https://docs.claude.com/claude-code) and [`codex`](https://developers.openai.com/codex) for all agent roles and verification:
  ```bash
  docker build -t nokto-agent-sandbox:latest sandbox/
  ```
  In the sandbox the CLIs authenticate through environment variables only: `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) for Claude, `CODEX_API_KEY` or `OPENAI_API_KEY` for Codex. `~/.claude` and `~/.codex` on the host are not mounted. Without Docker, `run`, `resume`, `plan`, `dry-run`, `review` and `verify` need `--unsafe-host`, and then the CLIs must be installed and authenticated on the host
- [gitleaks](https://github.com/gitleaks/gitleaks) 8 on `PATH` (or `AGENT_GITLEAKS_BIN`) for the second secret-scan layer. Without it the layer is skipped (`AGENT_GITLEAKS=auto`, the default); `AGENT_GITLEAKS=required` stops the task instead. Tested with 8.28.0
- `GEMINI_API_KEY` if Google Gemini should be available for code review and secondary review — called directly through the official [Google GenAI SDK](https://github.com/googleapis/js-genai) (`@google/genai`), with the model configurable through `GEMINI_MODEL` (default `gemini-3.6-flash`)
- `GITHUB_TOKEN` for `run` and `resume`: it is used to verify the base-branch protection (read access to the repository; classic branch protection also needs Administration: read) and to create pull requests. Without it, `run` stops unless `--allow-unprotected-base` is given. The `gh` CLI is not used: `doctor` reports GitHub as available only when `GITHUB_TOKEN` is set

Codex is optional. Claude can be used as the only implementer by specifying:

```yaml
allowedImplementers:
  - claude
```

Gemini is intentionally never used as an implementer: it is called through the API without a CLI sandbox and structurally cannot modify files. It participates in the review roles, where it only ever receives the diff text.

Sandbox and pipeline settings:

| Variable                                   | Purpose                                                                                      |
| ------------------------------------------ | -------------------------------------------------------------------------------------------- |
| `AGENT_SANDBOX_IMAGE`                      | Image for the agents, verification and egress proxy, default `nokto-agent-sandbox:latest`    |
| `AGENT_SANDBOX_ALLOW_HOSTS`                | Extra exact hosts, comma separated (`host` = port 443, or `host:port`); no wildcards         |
| `AGENT_SANDBOX_EGRESS_UPSTREAM`            | Corporate proxy the egress proxy chains to (`http://host:port`)                              |
| `AGENT_SANDBOX_DOCKER_BIN`                 | Docker CLI, default `docker`                                                                 |
| `AGENT_SANDBOX_USER`                       | `uid:gid` in the container, default the orchestrator's own (`0:0` with rootless Docker)      |
| `AGENT_SANDBOX_PIDS_LIMIT`                 | PID limit per container, default 1024                                                        |
| `AGENT_COMMIT_NAME` / `AGENT_COMMIT_EMAIL` | Identity of the orchestrator's commit, default `nokto-agent` / `nokto-agent@noreply.invalid` |
| `AGENT_STEP_RETRIES`                       | Retries for planning, validation, review and secondary review, 0–5, default 1                |
| `AGENT_GITLEAKS`                           | `auto` (default: used when installed), `required` or `off`                                   |
| `AGENT_GITLEAKS_BIN`                       | gitleaks binary, default `gitleaks` from `PATH`                                              |

### Audit and telemetry settings

| Variable                                                                  | Purpose                                                                                                                 |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `AGENT_ORCH_QUARANTINE_DIR`                                               | Directory for quarantine bundles, default `<auditDir>/quarantine`                                                       |
| `OTEL_EXPORTER_OTLP_ENDPOINT`                                             | OTLP/HTTP base URL; `/v1/logs` and `/v1/traces` are appended. Unset: nothing is exported                                |
| `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` / `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | Full URL for one signal, used as is. A signal without an endpoint is not exported                                       |
| `OTEL_EXPORTER_OTLP_HEADERS`                                              | `key=value,...`, URL-encoded, for example the receiver's API key header. A user name or password in the URL is rejected |
| `OTEL_EXPORTER_OTLP_PROTOCOL`                                             | Only `http/json`. Any other value stops every command                                                                   |
| `OTEL_EXPORTER_OTLP_TIMEOUT`                                              | Milliseconds per batch, retries included, default 10000                                                                 |
| `OTEL_SERVICE_NAME`                                                       | `service.name` of the export, default `nokto-agent-orchestrator`                                                        |

Each audit line becomes a log record with the line as its body and `nokto.audit.seq`, `nokto.audit.hash` and `nokto.audit.prev_hash` as attributes. Each `provider_call` becomes a span with provider, role, model, CLI version, cost and tokens, under one trace per `run`, `resume` or `publish` (root span `task <id>`). The trace id is in the `telemetry_export` event. The export sends the redacted events, with file paths, branch names, reasons and costs, to the receiver. A receiver that fails stops nothing: when the run ends, the failure is written to the audit file as `telemetry_export_failed`. A network error or status 429, 502, 503 or 504 is retried with increasing delay, or after `Retry-After`, for as long as `OTEL_EXPORTER_OTLP_TIMEOUT` allows. A retry can give the receiver the same record twice; `nokto.audit.seq` and `nokto.audit.hash` identify it. `doctor` shows the endpoints without query string and the header names, never their values.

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

`.env.example` lists every variable with safe default values. The orchestrator does not read `.env` itself. Load it explicitly, or export the variables:

```bash
node --env-file=.env dist/cli.js doctor
pnpm exec tsx --env-file=.env src/cli.ts doctor
```

### Installation from GitHub with npm

```bash
npm install github:noktohq/nokto-agent-orchestrator
```

This requires npm 11 (`npm install -g npm@11`). npm 10, which comes with Node.js 22, stops with `Cannot read properties of null (reading 'edgesOut')`.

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
nokto-agent plan --task tasks/example.yaml --unsafe-host
nokto-agent dry-run --task tasks/example.yaml
nokto-agent run --task tasks/example.yaml
nokto-agent run --task tasks/example.yaml --allow-unprotected-base
nokto-agent run --task tasks/example.yaml --unsafe-host
nokto-agent status
nokto-agent status --task-id <id>
nokto-agent resume --task-id <id>
nokto-agent cancel --task-id <id>
nokto-agent publish --task-id <id>
nokto-agent review --task <file> --worktree <dir>
nokto-agent verify --task <file> --worktree <dir>
nokto-agent audit verify
nokto-agent audit verify --task-id <id>
```

The commands are used as follows:

| Command                         | Purpose                                                                                                                                                                                                        |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `doctor`                        | Checks which providers, binaries, sandbox components and gitleaks are available, and shows the telemetry export                                                                                                |
| `doctor --base-branch <branch>` | Also checks the base branch protection; exits with code 1 when it does not meet the requirements                                                                                                               |
| `plan`                          | Creates an implementation plan in the sandbox without modifying files                                                                                                                                          |
| `dry-run`                       | Plans, validates, and creates a worktree without implementation or pull-request creation. State goes to `<stateDir>/dry-run` and never overwrites the state of a real run                                      |
| `run`                           | Runs the complete delivery workflow. `--allow-unprotected-base` skips the base-branch requirement and is audited                                                                                               |
| `run-queue`                     | Runs several tasks one after another with a shared cost limit and one pull request per task (see [Task queue](#task-queue))                                                                                    |
| `status`                        | Displays all stored tasks                                                                                                                                                                                      |
| `status --task-id <id>`         | Displays the complete history of one task, with failure kind, `resumable` and model usage                                                                                                                      |
| `resume`                        | Continues an interrupted task, or a failed task with a resumable failure kind, from the stored step. Takes the same flags as `run`                                                                             |
| `cancel`                        | Cancels a task. A running step stops within about a second; a failed task that could have been resumed becomes final                                                                                           |
| `publish`                       | Creates the pull request for a completed task whose pull-request creation failed (`pr_creation_skipped`), with the same guards as `run`                                                                        |
| `review`                        | Performs a standalone code review in the sandbox                                                                                                                                                               |
| `verify`                        | Performs standalone verification in the sandbox                                                                                                                                                                |
| `audit verify`                  | Checks the hash chain of every audit file, of one task (`--task-id <id>`) or of one file (`--file <path>`). Prints JSON per file with `ok`, `head` and the problems found; exits with code 1 when a file fails |

`plan`, `dry-run`, `run`, `run-queue`, `resume`, `review` and `verify` accept `--unsafe-host`: the agents and verification then run on the host without the sandbox, which is audited as `sandbox_disabled`.

Run the CLI directly from the source code during development:

```bash
pnpm run cli -- <command>
```

## MCP server

The following nine operations are exposed as MCP tools over stdio:

```text
agent_doctor
agent_plan_task
agent_run_task
agent_run_queue
agent_review_task
agent_get_status
agent_resume_task
agent_cancel_task
agent_publish_task
```

`agent_run_task`, `agent_run_queue` and `agent_resume_task` accept `allowUnprotectedBase` and `unsafeHost`, `agent_run_queue` also accepts `maxCostUsd` and `stopOnFailure`, `agent_plan_task` and `agent_review_task` accept `unsafeHost`, `agent_publish_task` accepts `allowUnprotectedBase`, and `agent_doctor` accepts `baseBranch`, with the same meaning as the CLI flags. `agent_doctor` returns `{ providers, sandbox, readiness, gitleaks, telemetry }`. When the client cancels `agent_run_queue`, the running task finishes and no more tasks start.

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
| `constraints.timeoutMinutes`           | Deadline for each run, from start or resume to pull request (default 30)              |
| `constraints.maxTotalMinutes`          | Total running time for the task across `run` and `resume` (1–1440); optional          |
| `constraints.maxCostUsd`               | Budget for the task's model cost, reported or calculated; optional                    |
| `constraints.allowedImplementers`      | Implementation agents in order of preference (default `codex`, then `claude`)         |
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

The suite has 729 tests in 52 files: 699 pass and 30 are skipped because they need real provider binaries, Docker, a real gitleaks binary or paid calls. [TESTRAPPORT.md](TESTRAPPORT.md) (Norwegian) documents how v2.1.0 was tested: commands, environment, what each test proves and what has not been tested.

The worktree-isolation and verification tests use real Git repositories in temporary directories, not mocks.

The CLI (`tests/cli.test.ts`) and the MCP server (`tests/mcp.test.ts`) are tested end to end without network or keys: every command and tool runs the real pipeline against a Git repository with a local bare remote, fake `claude` and `codex` binaries (`tests/fixtures/fake-agent.mjs`) and a local fake GitHub API. The MCP tests use the SDK client, in-process and over stdio. `tests/auditProbes.test.ts` replays the probes from the technical audit with their original inputs.

Line coverage in `src/` must be at least 85 % (`vitest.config.ts`). CI runs the suite with coverage and fails below it:

```bash
pnpm run test:coverage
```

Provider adapters are tested with mocked process execution, and the Gemini adapter with a mocked SDK. The standard test suite therefore performs no paid API calls and requires no API keys. The gitleaks layer is tested with a fake binary; with `NOKTO_GITLEAKS_TEST_BIN` set to a real gitleaks, the same tests also run against it (the CI job `security` downloads 8.28.0 and checks its SHA-256).

A real integration test against `claude -p` with a JSON schema is available through explicit opt-in. It costs money and is never run in CI:

```bash
RUN_LIVE_PROVIDER_TESTS=1
```

The CLI contract test runs the orchestrator's exact argv against the installed `claude` and `codex` binaries, with the prompt on stdin. It makes no paid calls: Claude is pointed at a local stub server and Codex stops at authentication. Argument errors fail the test. The stub also checks that the prompt arrives from stdin and that `--json-schema` reaches the API request unchanged (claude 2.1.352 sends it as the input schema of a `StructuredOutput` tool). Codex is run with `--output-schema` for the plan and review schemas.

```bash
NOKTO_CLI_CONTRACT=1 pnpm exec vitest run tests/contract
```

The tested versions are pinned in `src/providers/cliVersions.ts` (claude 2.1.352, codex 0.179.0). `doctor` warns when the installed version differs. `sandbox/Dockerfile` installs the same versions; `tests/sandbox/dockerfile.test.ts` checks it.

The sandbox acceptance tests run against real Docker: host credentials are invisible, unlisted hosts and ports are refused, an allowed host is reachable only through the proxy, `AWS_*`, `DATABASE_URL` and `*_API_KEY` are absent, Git can neither commit nor push, only the worktree is writable, a read-only call (planning, review) cannot write in the worktree or the repository root, input over 128 KiB reaches the agent on stdin, and cancellation removes the container:

```bash
docker build -t nokto-agent-sandbox:latest sandbox/
NOKTO_SANDBOX_DOCKER=1 pnpm exec vitest run tests/sandbox
```

## Evidence

Directly observed by running the commands below against this repository:

| Check                                                                   | Result                                                    |
| ----------------------------------------------------------------------- | --------------------------------------------------------- |
| `pnpm run lint`                                                         | Clean (ESLint)                                            |
| `pnpm run format:check`                                                 | Clean (Prettier)                                          |
| `pnpm run typecheck`                                                    | Clean (`tsc --noEmit`)                                    |
| `pnpm run test`                                                         | 699 passed, 30 skipped (52 test files)                    |
| `pnpm run test:coverage`                                                | 91.44 % line coverage in `src/` (requirement: 85 %)       |
| CLI contract test (claude 2.1.352, codex 0.179.0)                       | 11 passed                                                 |
| Sandbox tests with Docker 29.10.2                                       | 56 passed (7 files, 14 against real Docker)               |
| gitleaks tests against gitleaks 8.28.0                                  | 21 passed                                                 |
| OTLP export to OpenTelemetry Collector contrib 0.167.0 (manual, Docker) | Log records and spans received under one trace id         |
| `pnpm run build`                                                        | Succeeds                                                  |
| `pnpm audit --prod --audit-level=high`                                  | No known vulnerabilities (see [SECURITY.md](SECURITY.md)) |

CI (`.github/workflows/ci.yml`) runs four jobs on every push to `main` and
every pull request: `validate` (lint, format check, typecheck, test with the
coverage requirement, build),
`cli-contract` (installs the pinned `claude` and `codex` versions and runs the
CLI contract test), `sandbox` (builds `sandbox/Dockerfile`, starts both CLIs
under the container limits and runs the sandbox acceptance tests) and
`security` (`pnpm audit --prod --audit-level=high`, the gitleaks tests against
a pinned gitleaks release, then `gitleaks` secret scanning over the diff).

`.github/workflows/e2e-smoke.yml` runs every Monday and on demand: a one-file
task from contract to pull request in a test repository, with the real CLIs in
the sandbox, checked through the GitHub API and cleaned up afterwards. It makes
paid model calls and runs only once a test repository and its secrets are set
up (see [RUNBOOK.md](RUNBOOK.md#e2e-smoke-test)). The
smoke task passed on 29 December 2026, started by hand. The weekly run is off
until `E2E_REPO` is set.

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
AGENT_ORCH_REPO_ROOT=. pnpm run cli -- doctor
```

Each provider is reported independently and the orchestrator only uses what `doctor` finds. To run the example task with only some providers available:

- Claude plans and validates, so `run` needs the sandbox image with `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` set. Without Docker, `--unsafe-host` runs everything on the host instead, with the CLIs installed and authenticated there.
- Codex is first in line as implementer (`CODEX_API_KEY` or `OPENAI_API_KEY`), but in the sandbox it cannot change files under Docker's default seccomp profile (`doctor` shows `sandbox.codexWriteBlocker`). Claude then implements, and the change needs an independent review from Codex or Gemini (`GEMINI_API_KEY`). A key for Claude and one for Codex or Gemini are therefore enough. With Claude alone, `run` stops before the first model call (`requireIndependentReview`).
- `doctor` shows under `readiness` whether a contract with default values can run from plan to pull request, who will implement and review, and what is missing.
- `run` needs `GITHUB_TOKEN` to verify the base-branch protection. Without a token, `run` stops before planning. With `--allow-unprotected-base`, the run continues, pull-request creation is skipped (never simulated), and the run ends in phase `completed` instead of `pr_created`.

```bash
export AGENT_ORCH_REPO_ROOT=/path/to/repo   # required: the repository the task changes
export GEMINI_API_KEY=...                   # from Google AI Studio — never commit it
export GEMINI_MODEL=gemini-3.6-flash        # optional, this is the default
pnpm run cli -- run --task tasks/example.yaml
```

Environment variables for the Gemini provider:

| Variable                          | Purpose                                                                        |
| --------------------------------- | ------------------------------------------------------------------------------ |
| `GEMINI_API_KEY`                  | Enables the Gemini provider (code review and secondary review)                 |
| `GEMINI_MODEL`                    | Gemini model id, default `gemini-3.6-flash` — exact model ids change over time |
| `AGENT_GEMINI_TIMEOUT_SEC`        | Timeout in seconds per Gemini call, default 600                                |
| `AGENT_GEMINI_PRICE_USD_PER_MTOK` | Your price for the model; see [Cost control](#cost-control)                    |

## Cost control

Every call to `claude -p`, `codex exec`, and the Gemini API is a real invocation that may incur costs.

The following settings limit resource usage:

- `constraints.maxCostUsd` is the budget for the task. Before every model call the orchestrator checks the reported cost so far, and stops the task as `budget_exceeded` when the budget is used up. Each Claude call gets `--max-budget-usd` set to the smaller of `AGENT_CLAUDE_MAX_BUDGET_USD` and what remains of the budget.
- `run-queue --max-cost-usd` is a shared limit for all tasks in a queue. It is checked in the same way and applies in addition to `maxCostUsd`. The task that reaches it stops as `run_budget_exceeded` and can be resumed.
- `constraints.timeoutMinutes` is the deadline for each run (start or resume). Every provider call and verification command gets at most the remaining time, and the running call is stopped when the deadline passes (`deadline_exceeded`, resumable).
- `constraints.maxTotalMinutes` (optional) is the total running time for the task across `run` and `resume`. Time between runs does not count. When it is used up the running step is stopped and the task is final (`budget_exceeded`). If the change is already verified, the task ends as `completed` and `publish` opens the pull request.
- `constraints.maxRetries` limits the number of implementation attempts, and `AGENT_STEP_RETRIES` the retries of each model step.
- `AGENT_CLAUDE_TIMEOUT_SEC` (default 900), `AGENT_CODEX_TIMEOUT_SEC` (default 1800) and `AGENT_GEMINI_TIMEOUT_SEC` (default 600) limit each provider call.

Usage is stored in the task state (`usage`: cost, calls, calls without a complete price, input and output tokens; `activeMs`: running time) and in the audit log (`provider_call`). Claude reports its own cost (`total_cost_usd`). Codex and Gemini report tokens but no cost:

- Set the price of the model you use, in USD per million tokens, and their cost is calculated and counts against `maxCostUsd`: `AGENT_CODEX_PRICE_USD_PER_MTOK` and `AGENT_GEMINI_PRICE_USD_PER_MTOK`, in the form `input=<USD>,output=<USD>[,cached=<USD>]`. Without `cached`, cached input tokens cost the same as other input. The orchestrator has no built-in prices. The result is an estimate (`costEstimated: true` in `provider_call`): one flat price, without tiers or discounts. Neither provider can stop a call at a cost limit, so one call can go over the budget; the next is not started.
- Without a price their calls are counted in `unpricedCalls` and are not covered by `maxCostUsd`.

A call that is stopped by timeout, deadline or cancellation is counted and audited (`timedOut` or `aborted`), with the cost it managed to report. If it reported none, it is counted in `unpricedCalls`. For Claude, `maxBudgetUsd` in `provider_call` shows the limit the call was given. When `unpricedCalls` is above 0, the task can have cost more than `costUsd` shows, and the budget can be exceeded by those calls.

## Operations

See [RUNBOOK.md](RUNBOOK.md) for:

- health checks
- common failures
- troubleshooting
- cancellation
- cleanup
- the audit chain and quarantine bundles
- telemetry export failures
- incident handling
- releases

Changes per version, with upgrade steps, are in [CHANGELOG.md](CHANGELOG.md).

## Need this in your business?

**[Tell me what you want to automate →](https://nokto.no/en/kontakt/?fra=github-agent-orchestrator#kontaktForm)**

## License

MIT © 2026 Nokto — [nokto.no](https://nokto.no)
