[🇳🇴 Norsk](./RUNBOOK.no.md)

# RUNBOOK — nokto-agent-orchestrator

## Health check

```bash
nokto-agent doctor
nokto-agent doctor --base-branch main
```

`doctor` reports the actual (not assumed) availability of `claude`, `codex`, and GitHub access (`gh` CLI or `GITHUB_TOKEN`). For `claude` and `codex` it also reports whether the installed version is the contract-tested one. Under `sandbox` it reports the Docker version, whether the sandbox image exists, the host allowlist and the `claude` and `codex` versions inside the image; when the sandbox is unavailable it also prints a warning. Run this first for any unexpected failure — most operational problems are a missing or misconfigured provider, not a bug in the orchestrator.

GitHub is reported as available when only the `gh` CLI is installed, but pull-request creation and the base-branch check need `GITHUB_TOKEN`. `--base-branch` checks the branch protection and exits with code 1 when it does not meet the requirements.

```bash
nokto-agent status                 # all stored tasks and their phase
nokto-agent status --task-id <id>  # full history: every attempt, review, failure reason
```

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

The implementer and the verification commands run in Docker (see [SECURITY.md](SECURITY.md#sandbox)). The Docker daemon must run on the same host as the orchestrator, because the worktree is bind-mounted into the container.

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

`--unsafe-host` (MCP: `unsafeHost`) runs the implementer and the verification on the host without isolation. The agent then has the same file and network access as the orchestrator. The override is written to the audit log as `sandbox_disabled`. Use it only on a machine that holds nothing the agent must not read.

## Common failures

| Symptom                                                                                     | Likely cause                                                                                                                                                       | Action                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `doctor` shows `claude`/`codex` as `available: false`                                       | CLI not installed, or not on `PATH`                                                                                                                                | Install the CLI, or set `AGENT_CLAUDE_BIN`/`AGENT_CODEX_BIN` to the full path                                                                                                                                          |
| `doctor` warns that the version is not contract-tested                                      | The installed CLI differs from `src/providers/cliVersions.ts`                                                                                                      | Run `NOKTO_CLI_CONTRACT=1 pnpm exec vitest run tests/contract`. If it passes, update the pinned version                                                                                                                |
| `Basegrenen "<b>" er ikke tilstrekkelig beskyttet`                                          | No ruleset or branch protection, `GITHUB_TOKEN` missing, or the protection cannot be read                                                                          | See [Base-branch protection](#base-branch-protection)                                                                                                                                                                  |
| `Oppgave "<id>" kjøres allerede`                                                            | Another process holds the task lock (`<stateDir>/<id>.lock`)                                                                                                       | Wait for it to finish. A lock left by a dead process on the same host is taken over automatically. Remove the file only when the process is gone                                                                       |
| `Oppgave "<id>" har allerede lagret status`                                                 | `run` was started for an id that already has state                                                                                                                 | Use `resume --task-id <id>`, or give the contract a new id                                                                                                                                                             |
| `Statusfilen for "<id>" ...` (corrupt state)                                                | The state file is not valid JSON, has the wrong shape, or belongs to another id                                                                                    | Inspect `<stateDir>/<id>.json`. The orchestrator does not repair it                                                                                                                                                    |
| `NoImplementerAvailableError`                                                               | No provider in the contract's `allowedImplementers` is available                                                                                                   | Run `doctor`, install the missing CLI, or adjust `allowedImplementers`                                                                                                                                                 |
| `phase: "failed"` right after planning                                                      | Plan rejected by static checks or LLM validation                                                                                                                   | See `attempts[0].planValidation.reasons` in `status` output                                                                                                                                                            |
| `phase: "completed"` but `prUrl: null`                                                      | PR creation was skipped; the reason is in the `pr_creation_skipped` event in `audit/<id>.jsonl`                                                                    | `resume` does not retry it, because `completed` is a terminal phase. Push `agent/<id>-<attempt>` and open the PR by hand, or run the contract again under a new id. Secret findings never end here; they fail the task |
| `Mulig hemmelighet funnet <stage> ...` (audit log: `secret_detected`)                       | A commit patch, commit message, author line or the pull-request text matched a secret pattern. Stage: before review, before push, or before PR creation            | `phase: "failed"`, nothing pushed, no PR. The agent branch is kept locally in quarantine (`quarantinedBranch` in the event). See [Secret in quarantine](#secret-in-quarantine) — never override the scan               |
| `Filsti "<p>" er alltid blokkert (...)` (audit log: `scope_violation`, rule `hard_blocked`) | The agent changed CI, agent, IDE, hook, package-manager or scanner configuration, a key or secret file, or Git metadata                                            | No contract field opens these paths. Make the change by hand in a normal pull request                                                                                                                                  |
| `Filsti "<p>" er beskyttet (...)` (rule `protected`)                                        | The agent changed a manifest, lockfile, or build, test, lint or container configuration that is not in `scope.allowProtectedPaths`                                 | If the change is intended, add the exact path to `scope.allowProtectedPaths` and run the contract under a new id. Otherwise narrow the task                                                                            |
| `Filsti "<p>" er uforanderlig i kontrakten (...)` (rule `immutable`)                        | The net diff changes, deletes or changes the mode of a file that matches `scope.immutablePaths` and exists on the base branch                                      | Remove the path from `immutablePaths` only if the change is intended; otherwise narrow the task                                                                                                                        |
| `Ingen uavhengig gjennomgang: ...` (audit log: `independent_review_missing`)                | Only the implementer's own provider reviewed the change, for example Claude implemented and reviewed, and neither Codex nor Gemini was available                   | Run `doctor`. Install the `codex` CLI or set `GEMINI_API_KEY`, then run under a new id. `constraints.requireIndependentReview: false` lets the task continue and is recorded as `independent_review_waived`            |
| Review rejected: `Diffen er for stor til å gjennomgås i sin helhet`                         | The diff is larger than 100,000 characters. It is never truncated                                                                                                  | Split the task or narrow `allowedPaths`                                                                                                                                                                                |
| Review rejected: `Gjennomgangsresultatet har feil form` or `Fant ingen gyldig JSON`         | The reviewer's output did not match the review schema                                                                                                              | Counts as a rejected review and uses up attempts within `maxRetries`. If it repeats, run the CLI contract test against the installed version                                                                           |
| `Sandboxen kunne ikke startes: Docker svarer ikke ...` (audit log: `sandbox_unavailable`)   | The Docker daemon is not running, the user has no access to it, or `AGENT_SANDBOX_DOCKER_BIN` is wrong                                                             | Start Docker and check `docker version` as the orchestrator's user. The sandbox opens before any state is stored, so nothing has run: repeat the same `run` or `resume` command                                        |
| `Sandbox-imaget <image> finnes ikke lokalt`                                                 | The image is not built, or `AGENT_SANDBOX_IMAGE` names another tag                                                                                                 | `docker build -t nokto-agent-sandbox:latest sandbox/`. Images are never pulled (`--pull never`)                                                                                                                        |
| `Ugyldig vert i AGENT_SANDBOX_ALLOW_HOSTS` or another `Ugyldig AGENT_SANDBOX_*`             | A wildcard, scheme, path or invalid port in the setting                                                                                                            | Exact hosts only: `host` or `host:port`                                                                                                                                                                                |
| `Egress-proxyen svarte ikke innen 10 sekunder` or `Egress-proxyen feilet`                   | The image has no `node`, or the proxy cannot start                                                                                                                 | Run `doctor`. Check that the image is built from `sandbox/Dockerfile`                                                                                                                                                  |
| Implementation fails with an authentication error, only in the sandbox                      | The CLI is logged in on the host, but the key is not set as an environment variable                                                                                | Set `ANTHROPIC_API_KEY`/`CLAUDE_CODE_OAUTH_TOKEN` or `CODEX_API_KEY`/`OPENAI_API_KEY`. See [Sandbox](#sandbox)                                                                                                         |
| An agent or verification command times out on the network                                   | The host is not on the allowlist                                                                                                                                   | While the task runs, `docker logs <proxy>` shows `deny <host>:<port>` (find the name with `docker ps --filter label=nokto.sandbox=1`). Add the exact host to `AGENT_SANDBOX_ALLOW_HOSTS`                               |
| `Git-konfigurasjonen ... er endret mens oppgaven kjørte`                                    | `.git/config` or the global Git config changed during the run                                                                                                      | Find out what changed it before the next run. The orchestrator does not commit, fetch or push with a changed config                                                                                                    |
| `CommandNotAllowedError` during verification                                                | A command in `testRequirements.commands` uses a non-allowlisted binary, inline code (`node -e`, `python3 -c`, `npx` without `--no`) or a destructive git operation | Use only binaries from `ALLOWED_BINARIES` in `src/security/allowlist.ts`, and put code in a script file in the repository                                                                                              |
| `WorktreeError: ... already exists`                                                         | A previous run crashed mid-attempt and left a worktree behind                                                                                                      | `git worktree list`, `git worktree remove --force <path>`, `git worktree prune`                                                                                                                                        |
| Task stuck in `retry_pending`                                                               | No process has called `resume` after the interrupted run                                                                                                           | `nokto-agent resume --task-id <id>`                                                                                                                                                                                    |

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

## Resume

`resume` reuses the approved plan and starts the next implementation attempt. It does not continue from the step where the run stopped:

- The interrupted attempt counts as used. With `maxRetries: 0`, a resumed task fails at once.
- The worktree of the interrupted attempt is not removed. Remove it with `git worktree remove --force <path>`.
- A task in `completed`, `failed`, `cancelled` or `pr_created` is returned unchanged.
- `resume` takes the task lock and checks the base branch, like `run`. Dry-run cannot be resumed.

## Dry-run

`dry-run` stores its state in `<stateDir>/dry-run/` and its audit log in `<auditDir>/dry-run/`. It never overwrites the state of a real run with the same id, and it does not check the base branch. It holds the same task lock as a real run, so a dry-run and a real run of one id never overlap.

## Cancellation

```bash
nokto-agent cancel --task-id <id>
```

Sets `cancelled: true` on the stored state. A running task checks the flag between each step (before every attempt, before review, before secondary review, before verification) and stops with `phase: "cancelled"`. A step that is already running (an implementer or reviewer call) is not interrupted; cancellation takes effect when it returns. The CLI is not a daemon — cancellation only reaches a run that is actively polling the same `AGENT_ORCH_STATE_DIR` from another process.

## Cleanup

Runtime data lives outside git (`.gitignore`):

```bash
rm -rf .state      # stored task state, task locks and .state/dry-run
rm -rf audit       # JSONL audit logs, including audit/dry-run
rm -rf .worktrees  # git worktrees — prefer "git worktree remove" over rm where possible
```

Use `git worktree remove --force <path>` from the repo root instead of a raw `rm -rf` on a worktree directory — it keeps git's internal worktree registry consistent. Do not delete `.state` while a run is active: it holds the task locks.

The sandbox removes its containers and networks when the task ends, and removes leftovers from the same task id the next time it starts. If the orchestrator process was killed, list and remove the rest by label (only when no task is running):

```bash
docker ps -aq --filter label=nokto.sandbox=1
docker rm -f $(docker ps -aq --filter label=nokto.sandbox=1)
docker network ls -q --filter label=nokto.sandbox=1
docker network rm $(docker network ls -q --filter label=nokto.sandbox=1)
```

## Cost

Every `claude -p` call (planning, validation, review) and every `codex exec` call (implementation, secondary review) is a real, paid API call. `AGENT_CLAUDE_MAX_BUDGET_USD` limits each Claude call; the total cost of a task is not limited. `constraints.maxRetries` limits the number of implementation attempts. Each provider call has its own timeout (`AGENT_CLAUDE_TIMEOUT_SEC`, `AGENT_CODEX_TIMEOUT_SEC`, `AGENT_GEMINI_TIMEOUT_SEC`); at timeout the whole process group is killed. `constraints.timeoutMinutes` is used only as the timeout per verification command; the total runtime of a task is not enforced. Cost per call is not yet stored in the state or the audit log.

## Incident handling

1. **A run stops unexpectedly** — check `status --task-id <id>` for the last `failureReason`, and `audit/<id>.jsonl` for the full timestamped event history (secrets redacted).
2. **Suspected out-of-scope change** — at a scope violation the worktree and the local agent branch are both deleted, and nothing is pushed. The `scope_violation` events in `audit/<id>.jsonl` list the violating paths and rules. The commits remain unreachable objects until `git gc` prunes them; `git fsck --unreachable --no-reflogs` can usually find them.
3. **A PR was opened with unwanted content** — close it on GitHub. The orchestrator never pushes to `main` and never merges, so this is always reversible without touching the main branch.
4. **A run used `--allow-unprotected-base`** — the `base_protection_overridden` event records that the run went without protection and what was missing. Activate the ruleset before the next run.
5. **A run used `--unsafe-host`** — the `sandbox_disabled` event records that the implementer and verification ran on the host. Treat every file and credential the orchestrator's user can read as visible to the provider, and rotate what matters.
6. **Rolling back the orchestrator itself** — it never writes outside its own worktrees, state and audit directories during a run; `git revert` of the commit that introduced it is safe.
