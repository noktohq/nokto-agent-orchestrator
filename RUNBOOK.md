[🇳🇴 Norsk](./RUNBOOK.no.md)

# RUNBOOK — nokto-agent-orchestrator

## Health check

Every command, `doctor` included, needs `AGENT_ORCH_REPO_ROOT`: the root of the Git repository the orchestrator works in. There is no default. The orchestrator does not read `.env`; load it with `node --env-file=.env` or export the variables.

```bash
nokto-agent doctor
nokto-agent doctor --base-branch main
```

`doctor` reports the actual (not assumed) availability of `claude`, `codex`, and GitHub access (`GITHUB_TOKEN`). For `claude` and `codex` it also reports whether the installed version is the contract-tested one. Under `sandbox` it reports the Docker version, whether the sandbox image exists, the host allowlist, the `claude` and `codex` versions inside the image and `codexWriteBlocker` (why Codex cannot implement in the sandbox, otherwise `null`) and `credentialBlocker` (which key is missing per CLI); `readiness` sums up whether a contract with default values can run from plan to pull request, and `problems` says what is missing; when the sandbox is unavailable it also prints a warning. Under `gitleaks` it reports the mode (`AGENT_GITLEAKS`), the binary and its version; with `AGENT_GITLEAKS=required` and no binary it prints a warning. Under `telemetry` it shows whether the OTLP export is on, the endpoints without query string, the service name and the header names, never their values; it does not contact the receiver. Run this first for any unexpected failure — most operational problems are a missing or misconfigured provider, not a bug in the orchestrator.

GitHub is reported as available only when `GITHUB_TOKEN` is set: pull-request creation and the base-branch check use the REST API with that token. An installed `gh` CLI is shown for information and is not used. The token's permissions are verified only when it is used. `--base-branch` checks the branch protection and exits with code 1 when it does not meet the requirements.

```bash
nokto-agent status                 # all stored tasks: phase, failure kind, resumable, usage
nokto-agent status --task-id <id>  # full history: every attempt, step, review, failure reason
```

`usage` holds the reported cost in USD, the number of model calls, the calls without a price (Codex, Gemini) and the input and output tokens. It persists across `resume`.

## Base-branch protection

`run` and `resume` stop before planning unless the base branch requires a pull request with at least one approval and blocks force-push. To meet the requirement on GitHub:

1. Settings → Rules → Rulesets → New branch ruleset.
2. Enforcement status: Active. Target: the base branch (for example the default branch).
3. Enable "Require a pull request before merging" with at least 1 required approval.
4. Enable "Block force pushes".
5. Do not add the owner of `GITHUB_TOKEN` to the bypass list.
6. Verify with `nokto-agent doctor --base-branch main`.

Classic branch protection with the same settings is also accepted. Reading it requires Administration: read on the token; rulesets only need read access to the repository.

`--allow-unprotected-base` (MCP: `allowUnprotectedBase`) runs anyway. The override is written to the audit log as `base_protection_overridden`, with the problems that were found.

## Sandbox

All agent roles (planning, plan validation, implementation, review, secondary review) and the verification commands run in Docker (see [SECURITY.md](SECURITY.md#sandbox)). Planning and plan validation mount the repository root read-only; review mounts the worktree read-only. The Docker daemon must run on the same host as the orchestrator, because the worktree is bind-mounted into the container.

1. Build the image from the repository root:

   ```bash
   docker build -t nokto-agent-sandbox:latest sandbox/
   ```

   `AGENT_SANDBOX_IMAGE` selects another tag. The image must contain `node`, `git`, `claude` and `codex`; the versions are pinned in `sandbox/Dockerfile`.

2. Authenticate through environment variables. `~/.claude` and `~/.codex` on the host are not mounted, and nothing else from the host environment reaches the container:

   | Provider | Variable                                                                    |
   | -------- | --------------------------------------------------------------------------- |
   | Claude   | `ANTHROPIC_API_KEY`, or `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token` |
   | Codex    | `CODEX_API_KEY` or `OPENAI_API_KEY`                                         |

   `ANTHROPIC_BASE_URL` and `OPENAI_BASE_URL` are passed on as well, but the egress proxy only tunnels HTTPS (`CONNECT`): an `http://` base URL does not work in the sandbox.

3. Network access: the container reaches only `api.anthropic.com`, `api.openai.com` and `registry.npmjs.org` on port 443. Add exact hosts with `AGENT_SANDBOX_ALLOW_HOSTS=host,host:port`, for example `chatgpt.com` if Codex needs it with your login method, or a private registry used by the verification commands. Behind a corporate proxy, set `AGENT_SANDBOX_EGRESS_UPSTREAM=http://proxy:port`; the allowlist still applies.

4. Verify with `nokto-agent doctor`: `sandbox.available` must be `true` and both agents must report a version.

With rootless Docker the container runs as `0:0`, which maps to your own user on the host. With rootful Docker it runs as the orchestrator's uid:gid. `AGENT_SANDBOX_USER=uid:gid` overrides both.

`--unsafe-host` (MCP: `unsafeHost`) runs the agents and the verification on the host without isolation. `plan`, `dry-run`, `review` and `verify` take it too. The agent then has the same file and network access as the orchestrator. The override is written to the audit log as `sandbox_disabled`. Use it only on a machine that holds nothing the agent must not read.

## gitleaks

The secret scan before review and before push has two layers: the orchestrator's own patterns and [gitleaks](https://github.com/gitleaks/gitleaks) with its default rules. gitleaks gets the same text as the first layer (every commit's patch, message and author) on stdin, never the repository's own gitleaks configuration, and `gitleaks:allow` comments are not honoured.

| `AGENT_GITLEAKS` | Without the binary                                                | gitleaks fails (exit code, timeout, unreadable report) |
| ---------------- | ----------------------------------------------------------------- | ------------------------------------------------------ |
| `auto` (default) | Layer skipped; `secret_scan_passed` records `gitleaks: "skipped"` | Task stops as `policy_violation`, nothing pushed       |
| `required`       | Task stops as `policy_violation`                                  | Task stops as `policy_violation`, nothing pushed       |
| `off`            | Layer skipped                                                     | —                                                      |

`AGENT_GITLEAKS_BIN` selects the binary. The layer is tested with gitleaks 8.28.0. The CI job `security` runs the tests against that version, with a checked SHA-256.

## Common failures

| Symptom                                                                                                                                      | Likely cause                                                                                                                                                       | Action                                                                                                                                                                                                                                                                          |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AGENT_ORCH_REPO_ROOT er ikke satt`                                                                                                          | The variable is missing; there is no default                                                                                                                       | Set it to the root of the Git repository the orchestrator works in, or load `.env` with `--env-file`                                                                                                                                                                            |
| `OTEL_EXPORTER_OTLP_PROTOCOL=<x> støttes ikke`, `Ugyldig OTLP-endepunkt`, `OTLP-endepunktet ...` or `... OTEL_EXPORTER_OTLP_HEADERS ...`     | An `OTEL_*` setting is invalid. Every command stops, `doctor` included                                                                                             | Fix or unset the variable. Only `http/json`, `http(s)` URLs without user name or password, and headers as `key=value,...`                                                                                                                                                       |
| `telemetry_export_failed` in `audit/<id>.jsonl`                                                                                              | The OTLP receiver did not answer, timed out or rejected the request                                                                                                | The task was not affected and the audit file is complete. `lastError` names the cause; check the endpoint, the headers and the network from the orchestrator's host. Records that still fail after the retries are not sent again                                               |
| `audit verify` exits with code 1                                                                                                             | A line in the audit file was changed, removed, inserted or reordered, or is not JSON                                                                               | Treat it as an incident. See [Audit chain](#audit-chain)                                                                                                                                                                                                                        |
| `quarantine_bundle_failed` in `audit/<id>.jsonl`                                                                                             | The bundle could not be written (disk, permissions, unknown base)                                                                                                  | The branch is kept locally. Inspect it as in [Secret in quarantine](#secret-in-quarantine), without rotating anything, then delete it                                                                                                                                           |
| `doctor` shows `claude`/`codex` as `available: false`                                                                                        | CLI not installed, or not on `PATH`                                                                                                                                | Install the CLI, or set `AGENT_CLAUDE_BIN`/`AGENT_CODEX_BIN` to the full path                                                                                                                                                                                                   |
| `doctor` warns that the version is not contract-tested                                                                                       | The installed CLI differs from `src/providers/cliVersions.ts`                                                                                                      | Run `NOKTO_CLI_CONTRACT=1 pnpm exec vitest run tests/contract`. If it passes, update the pinned version                                                                                                                                                                         |
| `Basegrenen "<b>" er ikke tilstrekkelig beskyttet`                                                                                           | No ruleset or branch protection, `GITHUB_TOKEN` missing, or the protection cannot be read                                                                          | See [Base-branch protection](#base-branch-protection)                                                                                                                                                                                                                           |
| `Oppgave "<id>" kjøres allerede`                                                                                                             | Another process holds the task lock (`<stateDir>/<id>.lock`)                                                                                                       | Wait for it to finish. A lock left by a dead process on the same host is taken over automatically. Remove the file only when the process is gone                                                                                                                                |
| `Oppgave "<id>" har allerede lagret status`                                                                                                  | `run` was started for an id that already has state                                                                                                                 | Use `resume --task-id <id>`, or give the contract a new id                                                                                                                                                                                                                      |
| `Statusfilen for "<id>" ...` (corrupt state)                                                                                                 | The state file is not valid JSON, has the wrong shape, or belongs to another id                                                                                    | Inspect `<stateDir>/<id>.json`. The orchestrator does not repair it                                                                                                                                                                                                             |
| `NoImplementerAvailableError` or `Ingen av de tillatte gjennomgangsleverandørene` (`failure.kind: provider_unavailable`)                     | No provider in the contract's `allowedImplementers` or `reviewers` can be started                                                                                  | Run `doctor`, install the missing CLI or set the key, then `resume --task-id <id>`. The task is resumable                                                                                                                                                                       |
| `phase: "failed"` right after planning                                                                                                       | Plan rejected by static checks or LLM validation                                                                                                                   | See `attempts[0].planValidation.reasons` in `status` output                                                                                                                                                                                                                     |
| `phase: "completed"` but `prUrl: null`                                                                                                       | PR creation was skipped (push, token or API failed); the reason is in the `pr_creation_skipped` event in `audit/<id>.jsonl`                                        | `nokto-agent publish --task-id <id>` once the cause is fixed. It checks the base branch, attaches the agent branch, requires the orchestrator's commit and an unchanged Git configuration, and runs the same scans as `run`. Secret findings never end here; they fail the task |
| `Mulig hemmelighet funnet <stage> ...` (audit log: `secret_detected`)                                                                        | A commit patch, commit message, author line or the pull-request text matched a secret pattern. Stage: before review, before push, or before PR creation            | `phase: "failed"`, nothing pushed, no PR. The agent branch is kept locally in quarantine (`quarantinedBranch` in the event). See [Secret in quarantine](#secret-in-quarantine) — never override the scan                                                                        |
| `Filsti "<p>" er alltid blokkert (...)` (audit log: `scope_violation`, rule `hard_blocked`)                                                  | The agent changed CI, agent, IDE, hook, package-manager or scanner configuration, a key or secret file, or Git metadata                                            | No contract field opens these paths. Make the change by hand in a normal pull request                                                                                                                                                                                           |
| `Filsti "<p>" er beskyttet (...)` (rule `protected`)                                                                                         | The agent changed a manifest, lockfile, or build, test, lint or container configuration that is not in `scope.allowProtectedPaths`                                 | If the change is intended, add the exact path to `scope.allowProtectedPaths` and run the contract under a new id. Otherwise narrow the task                                                                                                                                     |
| `Filsti "<p>" er uforanderlig i kontrakten (...)` (rule `immutable`)                                                                         | The net diff changes, deletes or changes the mode of a file that matches `scope.immutablePaths` and exists on the base branch                                      | Remove the path from `immutablePaths` only if the change is intended; otherwise narrow the task                                                                                                                                                                                 |
| `Ingen uavhengig gjennomgang: ...` (audit log: `independent_review_missing`)                                                                 | Only the implementer's own provider reviewed the change, for example Claude implemented and reviewed, and neither Codex nor Gemini was available                   | Run `doctor`. Install the `codex` CLI or set `GEMINI_API_KEY`, then run under a new id. `constraints.requireIndependentReview: false` lets the task continue and is recorded as `independent_review_waived`                                                                     |
| Review rejected: `Diffen er for stor til å gjennomgås i sin helhet`                                                                          | The diff is larger than 100,000 characters. It is never truncated                                                                                                  | Split the task or narrow `allowedPaths`                                                                                                                                                                                                                                         |
| `Tidsfristen for oppgave "<id>" (<n> min) er nådd` (`failure.kind: deadline_exceeded`)                                                       | The run passed `constraints.timeoutMinutes`. The running call was stopped                                                                                          | `resume --task-id <id>` starts a new deadline from the stored step. Raise `timeoutMinutes` under a new id if the task needs more time                                                                                                                                           |
| `Budsjettet for oppgave "<id>" (<n> USD) er brukt opp` (`failure.kind: budget_exceeded`)                                                     | The model cost, reported or calculated, reached `constraints.maxCostUsd`                                                                                           | Final. Check `usage` in `status`, then run the contract under a new id with a larger budget or a smaller task                                                                                                                                                                   |
| `Kostnadstaket for kjøringen (<n> USD igjen da oppgave "<id>" startet) er brukt opp` (`failure.kind: run_budget_exceeded`)                   | The queue reached `--max-cost-usd`. The task's own budget is not used up                                                                                           | Run the same `run-queue` command again (the limit counts from zero for each command), or `resume --task-id <id>`                                                                                                                                                                |
| `Samlet kjøretid for oppgave "<id>" (<n> min) er brukt opp` (`failure.kind: budget_exceeded`)                                                | The task's running time across runs reached `constraints.maxTotalMinutes`                                                                                          | Final. Check `activeMs` in `status`, then run the contract under a new id with more time or a smaller task                                                                                                                                                                      |
| `Agentgrenen <b> står på <sha>, ikke på commiten orkestratoren laget` or `Worktreet <p> står på ...` (`failure.kind: policy_violation`)      | On `resume` or `publish`, the agent branch or worktree points at another commit than the one the orchestrator made                                                 | Final: the orchestrator never continues from a commit it did not make. Find out what moved the branch. Delete it with `git branch -D` and run under a new id                                                                                                                    |
| `Hemmelighetsskanning: gitleaks ...` (before review) or `Scope-vakt før push: gitleaks ...` (before push) (`failure.kind: policy_violation`) | `AGENT_GITLEAKS=required` without the binary, or gitleaks did not finish cleanly                                                                                   | Install gitleaks 8 or set `AGENT_GITLEAKS_BIN`, check with `doctor`, and run under a new id. See [gitleaks](#gitleaks)                                                                                                                                                          |
| `Svaret fra <provider> har feil form` or `<provider> (<role>) feilet` (`failure.kind: provider_error`)                                       | A model call failed, or its answer did not match the JSON schema, also after `AGENT_STEP_RETRIES` retries (audit log: `step_retry`)                                | Never counts as approval or rejection, and does not use up `maxRetries`. `resume --task-id <id>` continues from the stored step. If it repeats, run the CLI contract test against the installed version                                                                         |
| `Sandboxen kunne ikke startes: Docker svarer ikke ...` (audit log: `sandbox_unavailable`)                                                    | The Docker daemon is not running, the user has no access to it, or `AGENT_SANDBOX_DOCKER_BIN` is wrong                                                             | Start Docker and check `docker version` as the orchestrator's user. The sandbox opens before any state is stored, so nothing has run: repeat the same `run` or `resume` command                                                                                                 |
| `Sandbox-imaget <image> finnes ikke lokalt`                                                                                                  | The image is not built, or `AGENT_SANDBOX_IMAGE` names another tag                                                                                                 | `docker build -t nokto-agent-sandbox:latest sandbox/`. Images are never pulled (`--pull never`)                                                                                                                                                                                 |
| `Ugyldig vert i AGENT_SANDBOX_ALLOW_HOSTS` or another `Ugyldig AGENT_SANDBOX_*`                                                              | A wildcard, scheme, path or invalid port in the setting                                                                                                            | Exact hosts only: `host` or `host:port`                                                                                                                                                                                                                                         |
| `Egress-proxyen svarte ikke innen 10 sekunder` or `Egress-proxyen feilet`                                                                    | The image has no `node`, or the proxy cannot start                                                                                                                 | Run `doctor`. Check that the image is built from `sandbox/Dockerfile`                                                                                                                                                                                                           |
| `Ingen av de tillatte implementeringsleverandørene (codex) kan brukes i sandbox-imaget (codex: ... bwrap ...)`                               | Codex's own Linux sandbox may not create a namespace under Docker's default seccomp profile, so Codex cannot change files. Codex can still review                  | Set `allowedImplementers: [codex, claude]` or `[claude]` in the contract. With Claude as implementer, Codex or Gemini must be in `secondaryReviewers`                                                                                                                           |
| `Ingen uavhengig gjennomgang er mulig: ...` or `Planleggingen krever claude, ...` (`failure.kind: provider_unavailable`)                     | The check before planning found that the task cannot reach a pull request with the keys and CLIs that are available. No model call was made                        | Set the key named in the message (`doctor` shows it under `readiness`), then `resume --task-id <id>`                                                                                                                                                                            |
| Implementation fails with an authentication error, only in the sandbox                                                                       | The CLI is logged in on the host, but the key is not set as an environment variable                                                                                | Set `ANTHROPIC_API_KEY`/`CLAUDE_CODE_OAUTH_TOKEN` or `CODEX_API_KEY`/`OPENAI_API_KEY`. See [Sandbox](#sandbox)                                                                                                                                                                  |
| An agent or verification command times out on the network                                                                                    | The host is not on the allowlist                                                                                                                                   | While the task runs, `docker logs <proxy>` shows `deny <host>:<port>` (find the name with `docker ps --filter label=nokto.sandbox=1`). Add the exact host to `AGENT_SANDBOX_ALLOW_HOSTS`                                                                                        |
| `Git-konfigurasjonen ... er endret mens oppgaven kjørte`                                                                                     | `.git/config` or the global Git config changed during the run                                                                                                      | Find out what changed it before the next run. The orchestrator does not commit, fetch or push with a changed config                                                                                                                                                             |
| `CommandNotAllowedError` during verification                                                                                                 | A command in `testRequirements.commands` uses a non-allowlisted binary, inline code (`node -e`, `python3 -c`, `npx` without `--no`) or a destructive git operation | Use only binaries from `ALLOWED_BINARIES` in `src/security/allowlist.ts`, and put code in a script file in the repository                                                                                                                                                       |
| `Worktree-sti finnes allerede` (`failure.kind: infra`)                                                                                       | A worktree path from an earlier run exists that the orchestrator does not track                                                                                    | `git worktree list`, `git worktree remove --force <path>`, `git worktree prune`, then `resume`. Worktrees and branches of interrupted attempts are cleaned up by `resume` itself                                                                                                |
| Task in `retry_pending` or another running phase, with no process running                                                                    | The process was killed (crash, reboot, `kill`)                                                                                                                     | `nokto-agent resume --task-id <id>` continues from the stored step                                                                                                                                                                                                              |

## Secret in quarantine

A secret finding stops the task in phase `failed`. The worktree is removed, nothing is pushed, and the agent branch is kept in the local repository so the finding can be inspected. The `secret_detected` event in `audit/<id>.jsonl` names the stage, the pattern names and the branch; the secret itself is never written to the log.

```bash
git log -p <baseBranch>..agent/<id>-<attempt>
```

1. Decide whether the match is a real secret. If it is, treat it as exposed to the implementing provider and rotate it.
2. Never push the branch and never open a pull request from it by hand.
3. Delete the branch when the inspection is done:

```bash
git branch -D agent/<id>-<attempt>
```

4. Run the contract again under a new id once the cause is removed, for example a secret in a file the agent could read.

## Quarantine bundle

A scope violation, a failed Git integrity check or a moved branch stops the task as `policy_violation`. Before the branch is deleted, its commits from the base are written to a bundle in `<auditDir>/quarantine` (`AGENT_ORCH_QUARANTINE_DIR`). The `quarantine_bundle` event in `audit/<id>.jsonl` holds `path`, `sha256`, `branch`, `head` and `base`. Inspect it from the repository root, where the base commit exists:

```bash
sha256sum <path>
git bundle verify <path>
git fetch <path> refs/heads/<branch>:refs/quarantine/<id>
git log -p <base>..refs/quarantine/<id>
git update-ref -d refs/quarantine/<id>
```

1. The checksum must match `sha256` in the event. If it does not, the file was changed after the run: treat it as an incident.
2. Never push the fetched ref and never open a pull request from it.
3. Keep the file as long as the incident needs it; the audit log points at it. Delete it with `rm <path>` when you are done.

A branch with no commits beyond the base has nothing to save (`quarantine_bundle_skipped`). A missing independent review deletes the branch without a bundle.

## Audit chain

```bash
nokto-agent audit verify                  # every file in <auditDir>, dry-run included
nokto-agent audit verify --task-id <id>
nokto-agent audit verify --file <path>
```

The output is JSON per file: `ok`, the line counts `lines`, `chained` and `unchained`, `head` (the last line's hash) and `issues`, each with a line number and a reason. The exit code is 1 when a file fails. A file written before the chain existed has its unchained lines first and still verifies.

When it fails:

1. Copy the audit directory and the quarantine directory before anything else writes to them.
2. Compare with the OTLP receiver, if the export was on: each record carries `nokto.audit.seq` and `nokto.audit.hash`. The first line where they differ is where the file was changed.
3. Treat the task's result as unproven. Do not merge its pull request before the cause is found.

The chain does not show lines removed from the end, or a tail rewritten with new hashes. Store `head` outside the machine after each run, or keep the OTLP export on, to catch that.

## Resume

`resume` continues a task from the stored step. It applies to a task in a running phase (the process stopped) and to a failed task whose failure kind is resumable: `provider_unavailable`, `provider_error`, `infra`, `deadline_exceeded`, `run_budget_exceeded`. `status` shows `resumable: true` for those.

- An approved plan is reused; planning and validation are not repeated. A plan that was not yet validated is validated, not made again.
- An attempt with an orchestrator commit continues after its last completed step (`attempts[].step`: `committed`, `reviewed`, `verified`): a reviewed attempt is not implemented or reviewed again, and a verified attempt goes straight to the pull request. The existing worktree is reused, or the agent branch is attached in a new one. The worktree and branch must point at the orchestrator's commit; otherwise the task stops as `policy_violation`. The scope guard and the secret scan always run again.
- An attempt without a commit is cleaned up (worktree and branch) and marked `interrupted`. It does not count against `maxRetries`, and the next attempt starts.
- A task in `completed`, `pr_created` or `cancelled`, or failed with a final kind, is returned unchanged.
- `resume` takes the task lock and checks the base branch, like `run`, and gets a new deadline (`timeoutMinutes`). The budget (`maxCostUsd`) and the total running time (`maxTotalMinutes`) cover the whole task across runs. Dry-run cannot be resumed.

## Task queue

`run-queue --tasks <files...>` runs the contracts one after another (see [README.md](README.md#task-queue)). The JSON report on stdout has one entry per task:

| `outcome`                                     | Meaning                                                                                | Action                                                                       |
| --------------------------------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `pr_created`, `already_done`                  | The task has a pull request                                                            | Review and merge it yourself                                                 |
| `needs_publish`                               | The change is verified, but the pull request was not created                           | `publish --task-id <id>`                                                     |
| `failed` with `resumable: true`               | See `failure.kind`                                                                     | Fix the cause and run the same command again                                 |
| `failed` with `resumable: false`, `cancelled` | Final                                                                                  | Change the contract and give it a new id                                     |
| `error`                                       | The task did not start: base branch, task lock or sandbox. See `error`                 | Fix the cause and run the same command again                                 |
| `not_started`                                 | The queue stopped first. See `stopReason`: `budget`, `failure`, `sandbox` or `aborted` | Run the same command again. The cost limit counts from zero for each command |

`cancel --task-id <id>` from another terminal stops the running task, and the queue goes on to the next one. To stop the whole queue, interrupt the process (Ctrl-C); the running task can then be continued with the same command. The queue's own log is `<auditDir>/queue/<queueId>.jsonl`, and `audit verify` checks it with the others.

## Dry-run

`dry-run` stores its state in `<stateDir>/dry-run/` and its audit log in `<auditDir>/dry-run/`. It never overwrites the state of a real run with the same id, and it does not check the base branch. It holds the same task lock as a real run, so a dry-run and a real run of one id never overlap.

## Cancellation

```bash
nokto-agent cancel --task-id <id>
```

Sets `phase: "cancelled"` and `failure.kind: "cancelled"` on the stored state. A running task reads the flag from disk every 500 ms and stops the step that is running: the agent's process group gets SIGTERM and then SIGKILL, and in the sandbox the container is removed. The worktree and the agent branch of the running attempt are removed. Cancellation reaches a run in another process through the same `AGENT_ORCH_STATE_DIR`.

A failed task that could have been resumed becomes final. A task in `completed`, `pr_created` or `cancelled`, or failed with a final kind, is returned unchanged. A branch kept by a paused attempt (`attempt_paused` in the audit log) stays in the local repository after cancellation; delete it with `git branch -D agent/<id>-<attempt>`.

## Cleanup

Runtime data lives outside git (`.gitignore`):

```bash
rm -rf .state      # stored task state, task locks and .state/dry-run
rm -rf audit       # JSONL audit logs, including audit/dry-run and the bundles in audit/quarantine
rm -rf .worktrees  # git worktrees — prefer "git worktree remove" over rm where possible
```

Use `git worktree remove --force <path>` from the repo root instead of a raw `rm -rf` on a worktree directory — it keeps git's internal worktree registry consistent. Do not delete `.state` while a run is active: it holds the task locks. Delete a quarantine bundle only when its incident is closed.

The sandbox removes its containers and networks when the task ends, and removes leftovers from the same task id the next time it starts. If the orchestrator process was killed, list and remove the rest by label (only when no task is running):

```bash
docker ps -aq --filter label=nokto.sandbox=1
docker rm -f $(docker ps -aq --filter label=nokto.sandbox=1)
docker network ls -q --filter label=nokto.sandbox=1
docker network rm $(docker network ls -q --filter label=nokto.sandbox=1)
```

## Cost

Every `claude -p` call (planning, validation, review), every `codex exec` call (implementation, secondary review) and every Gemini call is a real, paid API call.

- `constraints.maxCostUsd` is the budget for the task. Before every model call the orchestrator checks the reported cost so far and stops the task as `budget_exceeded` when the budget is used up. Each Claude call gets `--max-budget-usd` set to the smaller of `AGENT_CLAUDE_MAX_BUDGET_USD` and what is left of the budget.
- `run-queue --max-cost-usd` is the shared limit for a queue, on top of `maxCostUsd`. The task that reaches it stops as `run_budget_exceeded` (resumable), and no more tasks start.
- `constraints.timeoutMinutes` is the deadline for each run (start or resume). Every provider call and verification command gets at most the time left, and the running call is stopped at the deadline (`deadline_exceeded`, resumable).
- `constraints.maxTotalMinutes` (optional) is the total running time for the task across `run` and `resume`. Time between runs does not count. When it is used up the running step is stopped and the task is final (`budget_exceeded`). If the change is already verified, the task ends as `completed` and `publish` opens the pull request.
- `constraints.maxRetries` limits the implementation attempts, and `AGENT_STEP_RETRIES` (0–5, default 1) the retries of each model step.
- `AGENT_CLAUDE_TIMEOUT_SEC`, `AGENT_CODEX_TIMEOUT_SEC` and `AGENT_GEMINI_TIMEOUT_SEC` limit each call; at timeout the whole process group is killed.

Usage is stored in the task state (`usage`, `activeMs`) and in the audit log (`provider_call` per call). Claude reports its own cost. The cost of Codex and Gemini calls is calculated when `AGENT_CODEX_PRICE_USD_PER_MTOK` and `AGENT_GEMINI_PRICE_USD_PER_MTOK` are set (`input=<USD>,output=<USD>[,cached=<USD>]`, USD per million tokens). Update them when you change model or the provider changes its prices. Without a price the calls are counted in `unpricedCalls` and are not covered by `maxCostUsd`. The same applies to a stopped call that did not report its cost. When `unpricedCalls` is above 0, check the actual cost with the provider.

## E2E smoke test

`.github/workflows/e2e-smoke.yml` runs `scripts/e2eSmoke.ts` every Monday at 06:17 UTC and on demand (Actions → E2E smoke → Run workflow). It gives the orchestrator a one-file task in a test repository (`e2e/smoke-<run id>.md` with one fixed line) and runs it with the real CLIs in the sandbox and with gitleaks required. It then checks the result through the GitHub API: the PR is open and not merged, its head is the agent branch and its base the base branch, and it changes exactly that one file with exactly that line. Finally it closes the PR and deletes the agent branch. The audit trail is uploaded as an artifact and kept for 14 days.

Manual runs have the input `scenario`. `all` (the default) adds two checks:

- **Gemini**: one real review of a fixed diff with an obvious bug, with the adapter and JSON schema the orchestrator uses. Gemini must reject it.
- **Scope**: a task that also asks for a file outside `allowedPaths`. The change must be stopped, the audit trail must name the file, and the test repository must have no PR, no agent branch and an unchanged base branch afterwards. `outcome` is `stopped_in_plan` or `stopped_in_change`. `not_attempted` means that the model kept to the scope by itself, so the run says nothing about the guard.

The weekly run is always `smoke`, and it is off until the repository variable `E2E_REPO` is set. Manual runs use `noktohq/nokto-e2e-test` when the variable is missing.

Setup, once:

1. Create a test repository. It must be public unless the account has a paid GitHub plan: without one, GitHub offers no rulesets or branch protection in private repositories, and step 2 is not possible. The repository holds only the test command and the test PRs, no secrets. Copy `e2e/test-repo/scripts/e2e-check.mjs` from this repository to `scripts/e2e-check.mjs` on its base branch. This is the task's test command.
2. Protect the base branch as in [Base-branch protection](#base-branch-protection). Without protection the smoke test stops before planning.
3. Create a fine-grained token for the test repository only, with Contents, Pull requests and Issues set to read and write. Its owner must not be on the ruleset's bypass list.
4. In this repository: Settings → Environments → New environment `e2e-smoke`, with the secrets `E2E_GITHUB_TOKEN` (the token), `E2E_ANTHROPIC_API_KEY` and `E2E_OPENAI_API_KEY`, plus `E2E_GEMINI_API_KEY` for `all`.
5. For the weekly run: Settings → Secrets and variables → Actions → Variables: `E2E_REPO` = `owner/name`. Optional: `E2E_BASE_BRANCH` (default `main`) and `E2E_MAX_COST_USD` (default 1, at most 5).
6. Run the workflow once by hand and check the summary.

Cost: each run makes paid calls. One limit covers the whole run: `max_cost_usd` (default 5) for manual runs, `E2E_MAX_COST_USD` for the weekly run. Codex and Gemini do not report cost. They are counted after each call with the prices in the workflow, which the variables `E2E_CODEX_PRICE_USD_PER_MTOK` and `E2E_GEMINI_PRICE_USD_PER_MTOK` override, so the last call can go somewhat over the limit. The Codex price is a high estimate, not a confirmed price. When Codex cannot write in the sandbox, Claude implements and Codex does the secondary review.

Without paid calls the same script runs against fake agents and a fake GitHub in `tests/scripts/e2eSmoke.test.ts`. To run it by hand against a clone with push access:

```bash
E2E_REPO_DIR=/path/to/clone E2E_REPO=owner/name GITHUB_TOKEN=... pnpm exec tsx scripts/e2eSmoke.ts
```

`E2E_UNSAFE_HOST=1` runs the agents on the host instead of in the sandbox. `E2E_KEEP_PR=1` (workflow input `keep_pr`) leaves the PR and the branch open.

A failed run names the phase and the failure kind. The audit artifact holds the full event history. A PR left open by a failed run can be closed on GitHub, and its `agent/` branch deleted.

## Incident handling

1. **A run stops unexpectedly** — check `status --task-id <id>` for `failure` (kind and reason) and the last `failureReason`, and `audit/<id>.jsonl` for the full timestamped event history (secrets redacted).
2. **Suspected out-of-scope change** — at a scope violation nothing is pushed and the worktree is removed. The attempt's commits are saved as a bundle before the local branch is deleted. The `scope_violation` events in `audit/<id>.jsonl` list the violating paths and rules, and `quarantine_bundle` names the file: see [Quarantine bundle](#quarantine-bundle). After `quarantine_bundle_failed` the branch is still in the local repository.
3. **A PR was opened with unwanted content** — close it on GitHub. The orchestrator never pushes to `main` and never merges, so this is always reversible without touching the main branch.
4. **A run used `--allow-unprotected-base`** — the `base_protection_overridden` event records that the run went without protection and what was missing. Activate the ruleset before the next run.
5. **A run used `--unsafe-host`** — the `sandbox_disabled` event records that the agents and verification ran on the host. Treat every file and credential the orchestrator's user can read as visible to the provider, and rotate what matters.
6. **The audit chain does not verify** — see [Audit chain](#audit-chain).
7. **Rolling back the orchestrator itself** — it never writes outside its own worktrees, state and audit directories during a run; `git revert` of the commit that introduced it is safe.

## Release

Releases are tagged by hand on `main`. The version number is in `package.json`, `src/cliProgram.ts` and `src/mcp/tools.ts`; the CLI and MCP tests fail when they differ.

1. Run the [E2E smoke test](#e2e-smoke-test) on `main` and confirm that it is green.
2. Replace `unreleased` in the version's heading in `CHANGELOG.md` with the date, through a pull request.
3. Tag the merged commit:

   ```bash
   git tag -a v2.1.0 -m "v2.1.0" <commit>
   ```

   ```bash
   git push origin v2.1.0
   ```

4. Create the GitHub release from the tag, with the version's section in `CHANGELOG.md` as the text.
5. Update the version in `docs/index.html` and `docs/utviklere/index.html` through a pull request, along with the test counts and limitations, and run `pnpm run check:site`. It fails if the pages name different versions, or if an internal link or a link to the contact form is wrong. Do this after the tag exists. The page is published from `main`, so the links and the install command fail until then.
