# Changelog

Version numbers follow [Semantic Versioning](https://semver.org/).

## Unreleased

### Changed

- **Node.js 22.13 or later is required** (was 20). `commander` 15 has required 22.12 since 1.0.0, ESLint 10 (development only) requires 22.13, and Node.js 20 no longer gets security updates. CI and the Cloud Run image also use Node.js 22.
- **Task contracts are read as YAML 1.2** (`js-yaml` 5). Anchors and merge keys (`<<`) work as before. An unquoted date such as `2026-12-28` is now text instead of being rejected in a text field. The YAML 1.1 tags `!!binary`, `!!set`, `!!omap`, `!!pairs` and `!!timestamp`, and lists or objects as keys, are now rejected.

### Fixed

- **Codex can log in to the sandbox with only `OPENAI_API_KEY` set.** The CLI reads `CODEX_API_KEY` alone, so the key is now passed under that name too when `CODEX_API_KEY` is missing. `doctor` already reported the key as sufficient, but the task stopped with "Not logged in" in the Codex review, after paid Claude calls. Nothing changes with `--unsafe-host`.

## 2.1.0 – 2026-12-28

A contract without provider lists now works in the Docker sandbox with a key for Claude and one for Codex or Gemini, and several tasks can run as one queue. There are no breaking changes to the contract format, the commands or the MCP tools.

Upgrading: a contract that leaves out `constraints.allowedImplementers` can now be implemented by Claude. Set `allowedImplementers: [codex]` to keep Codex only. In the sandbox, a CLI without a key in the environment counts as unavailable.

### Added

- **Task queue: `run-queue` and the MCP tool `agent_run_queue`.** Runs several contracts one after another with a shared cost limit (`--max-cost-usd`) and one branch and pull request per task. The same command continues a stopped queue; the limit counts from zero for each command. Nothing is merged. See [Task queue](README.md#task-queue).
- The resumable failure kind `run_budget_exceeded`, for a task stopped by the queue's limit. The task's own `maxCostUsd` is unchanged.
- `doctor` and `agent_doctor` report `readiness`: whether a contract with default values can run from plan to pull request, who will implement and review, and what is missing. `sandbox.credentialBlocker` shows which key is missing.

### Changed

- **`constraints.allowedImplementers` defaults to `[codex, claude]`** (was `[codex]`). Under Docker's default seccomp profile Codex cannot change files, so Claude implements and Codex reviews. The container restrictions and the requirement for an independent review are unchanged.
- **`run` checks before the first paid call that the task can get an implementer, a primary review and an independent review.** It stops as `provider_unavailable`, which is resumable. A missing independent review used to show only after paid planning, implementation and review.
- A plan that was paid for but not yet validated is stored, and `resume` validates it instead of making a new one.

### Verified

- The complete flow from `run-queue` to pull request in the real Docker sandbox, with real containers, seccomp profile, egress proxy and Git, and with fake model answers. Commands, results and limits are in [TESTRAPPORT.md](TESTRAPPORT.md) (Norwegian).

### Not verified

- An end-to-end run from contract to pull request with real model calls, for a single task or a queue.
- Claude in any role and Gemini, with real model calls. Only Codex as secondary reviewer has been checked, against 2.0.0.

## 2.0.1 – 2026-12-28

Not tagged or released on its own. Its changes are included in 2.1.0.

Fixes a fault in 2.0.0 found by the first real model calls: Codex, the default implementer, cannot change files in the Docker sandbox. There are no breaking changes.

Upgrading: a contract that allows only Codex as implementer, or that leaves out `constraints.allowedImplementers`, now stops before planning in the sandbox. Set `allowedImplementers: [codex, claude]` or `[claude]`, and keep Codex or Gemini in `secondaryReviewers`.

### Fixed

- **Codex as implementer in the Docker sandbox no longer ends in a paid call without changes.** Docker's default seccomp profile blocks the user namespace that Codex's own sandbox needs. In 2.0.0, Codex answers with exit 0 and no changed file. The orchestrator now detects this without a model call, uses the next provider in `constraints.allowedImplementers`, and stops before planning when there is none. The container restrictions are unchanged, so Codex still cannot implement there; it can still review.
- `run` stops before the paid planning calls when no allowed implementer is installed. It used to stop after them.

### Added

- `doctor` and `agent_doctor` report `sandbox.codexWriteBlocker`.
- The E2E smoke test also allows Claude as implementer, so Claude and Codex are both called when Codex can only review.

### Verified with real model calls

- Codex as secondary reviewer, against 2.0.0 in the sandbox: five reviews gave the expected outcome. OpenAI accepts the review schema, and Codex needs no host beyond the default allowlist with an API key.

### Not verified

- An end-to-end run from contract to pull request with real model calls. The weekly smoke test is in place but has not run.
- Claude in any role and Gemini, with real model calls.

## 2.0.0 – 2026-12-27

This version contains the P0 and P1 work after the December 2026 audit. What remains open is listed under [Known limitations](SECURITY.md#known-limitations).

Upgrade from 1.0.0. That version places `-a never` after `codex exec`, and codex-cli rejects the call (observed with 0.144.6 and 0.179.0). Codex is the default implementer, so tasks stop at implementation.

### Breaking changes

- **Docker is required.** `plan`, `dry-run`, `run`, `resume`, `review` and `verify` run the agents and the verification commands in a sandbox image that you build from `sandbox/Dockerfile`. `--unsafe-host` runs them on the host instead and is written to the audit log.
- **The CLIs authenticate through environment variables only** in the sandbox: `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`, and `CODEX_API_KEY` or `OPENAI_API_KEY`. Logins stored in `~/.claude` and `~/.codex` are not used.
- **`AGENT_ORCH_REPO_ROOT` is required,** also by `doctor`. It used to default to the package's own directory.
- **The base branch must be protected.** `run` and `resume` need `GITHUB_TOKEN` and stop before planning unless the base branch requires a pull request with at least one approval and blocks force pushes. `--allow-unprotected-base` overrides this and is written to the audit log.
- **An independent review is required.** A task fails when only the implementer's own provider has reviewed the change. Set `constraints.requireIndependentReview: false` to allow it.
- **Reviews fail closed.** A `major` finding now blocks the change, as `blocker` does. A diff above 100,000 characters is rejected; it used to be cut at 60,000 and reviewed anyway.
- **More files are off limits.** Agent, CI, IDE, hook, package manager and scanner configuration and secret files are always blocked. Manifests, lockfiles, build, test and lint configuration and Docker files need their exact path in `scope.allowProtectedPaths`.
- **Inline code is blocked in verification commands:** `node -e`, `python3 -c`, scripts from stdin, `npx` and `npm exec` without `--no`, `pnpm dlx` and `pnpm create`.
- **`constraints.timeoutMinutes` is the deadline for the whole run,** not for each verification command. `constraints.maxCostUsd` is now enforced, for Claude calls and for Codex and Gemini calls with a configured price.
- **`resume` continues from the last saved step** instead of starting a new attempt. `cancel` stops the step that is running. A failed task that could have been resumed is final after `cancel`.
- **The output of `doctor` and `agent_doctor` is an object:** `{ providers, sandbox, gitleaks, telemetry }`. It used to be a list of providers. GitHub is reported as available only when `GITHUB_TOKEN` is set; an installed `gh` no longer counts.
- **The default Gemini model is `gemini-3.6-flash`.** Override it with `GEMINI_MODEL`.

### Added

- Docker sandbox with a read-only root file system, an empty home directory, no capabilities, and network access only through a proxy with an exact host allowlist.
- gitleaks as a second secret scanning layer (`AGENT_GITLEAKS`).
- Structured output with JSON Schema for plans and reviews, validated with zod.
- Failure kinds, automatic retries per model step (`AGENT_STEP_RETRIES`) and usage per task in `status`. Calls that are stopped are counted too.
- `publish` and the MCP tool `agent_publish_task`, for a finished task whose pull request was skipped.
- A hash chain in the audit log and `audit verify`. Commits from a stopped attempt are saved as a Git bundle before the branch is deleted.
- Export of audit events and model calls over OTLP/HTTP JSON (`OTEL_EXPORTER_OTLP_*`), with retries of transient errors.
- `AGENT_CODEX_PRICE_USD_PER_MTOK` and `AGENT_GEMINI_PRICE_USD_PER_MTOK`: your price for the model, used to calculate the cost of Codex and Gemini calls.
- `constraints.maxTotalMinutes` in the contract, for the total running time across `run` and `resume`.
- `scope.immutablePaths` in the contract, for files that must not change.
- `doctor --base-branch`, and a warning when the installed CLI versions are not the contract-tested ones.

### Changed

- The orchestrator commits the changes. The agent no longer does.
- Prompts are sent to the CLIs on stdin, never as arguments.
- Secret scanning covers every commit, before review and before push, and the pull request text. It recognizes more formats. A branch with a finding is kept locally and never pushed.
- A timeout or cancellation stops the whole process group or the container, so child processes do not survive.
- Task state is validated when it is loaded, each task has a lock, and dry runs are stored separately.

### Dependencies

- `@typescript-eslint` 8.77.0, `minimatch` 11.0.19, `semver` 7.8.6 and `hono` 4.13.28. `pnpm audit` reports no known vulnerabilities, dev dependencies included (2026-12-27).

### Upgrading from 1.0.0

1. Build the sandbox image: `docker build -t nokto-agent-sandbox:latest sandbox/`.
2. Set `AGENT_ORCH_REPO_ROOT`, `GITHUB_TOKEN` and the provider keys as environment variables.
3. Protect the base branch: see [Base-branch protection](RUNBOOK.md#base-branch-protection).
4. Go through your task contracts: `timeoutMinutes` covers the whole run, and protected files must be listed in `allowProtectedPaths`. Contracts from 1.0.0 load unchanged; the new fields have default values.
5. Check the setup: `nokto-agent doctor --base-branch main`.

### Known issues

- `npm install github:…` needs npm 11. npm 10, which comes with Node.js 20 and 22, stops with `Cannot read properties of null (reading 'edgesOut')`, also for 1.0.0. pnpm is not affected.

### Not verified

- An end-to-end run with real model calls. This version is released without it: the weekly smoke test is in place but has not run. The tests use fake agents and a fake GitHub; the contract tests run the real Claude and Codex CLIs without model calls.
- Whether OpenAI and Gemini accept every keyword in the JSON schemas.
- Codex's own Linux sandbox inside the container, DNS from the container, rootless Docker and Docker Desktop.

## 1.0.0 – 2026-12-05

First versioned release. See the [release notes](https://github.com/noktohq/nokto-agent-orchestrator/releases/tag/v1.0.0).
