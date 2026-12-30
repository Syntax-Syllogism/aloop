---
title: Operational run commands
description: Inspect, replay, cancel, reconcile, clean up, diagnose aloop runs, and run local quality checks.
---

# Operational run commands

These subcommands read the saved run state in the repository's `runsDir` (default `.loop/runs`). Run them from the repository or any subdirectory. If the run uses a config file outside the repository, pass `--config path/to/loop.config.mjs`. The path is resolved from the current directory.

Every operational command supports `--json`, and `aloop <command> --help` prints its usage and options. If you don't pass a config file and there's no `loop.config.mjs`, the package defaults apply. A config file that exists but can't be imported is an error, not a silent fallback to defaults.

Commands find runs from the repository root and the configured `runsDir`, so running from a different subdirectory doesn't create a second run inventory.

## Inspecting runs

```sh
aloop list
aloop status my-spec
aloop inspect my-spec
```

- `list` shows saved runs, newest first: name, derived status, current phase, branch, update time, and the pull-request URL if one was recorded.
- `status` prints the same summary for one run, including when the current phase started. When the latest stalled agent phase recorded a cause, it adds a `cause` line, for example `cause    : claude exited 1: is_error, subtype=success, 15 permission denials (Bash)`. JSON output carries it as `failureCause`.
- `inspect` adds the run directory. In JSON mode it includes the full saved state and manifest. In human mode it prints per-phase evidence: input and output SHAs, prompt and configuration hashes, engine, verdicts, gate receipts, the full `failure` object (including `failure.engine` and the stderr tail), and artifact paths.

The derived status is one of `running`, `interrupted`, `completed`, `stalled`, `cancelled`, or `unknown`.

- A live lock or active command counts as `running`, so a process that's still shutting down isn't mistaken for a stale run.
- A saved `running` state with no live runner or command is `interrupted`. Resume it with `aloop --name <name> --resume`, or mark it cancelled with `aloop cancel <name>`.

## Watching runs

`watch` polls one or more repositories and writes one event for each change it sees. It polls every 15 seconds by default. Use `--interval` to change that, with a minimum of 1 second. A change that starts and ends between polls is coalesced, so only the net state is reported.

```sh
# Stream changes from multiple repositories
aloop watch --repo ../warden-core --repo ../warden-app

# Wake a caller after the next status-related change, with an idle limit
aloop watch --once --timeout 30m --only status --repo ../warden-app

# Include a snapshot so changes between starting aloop and watch are visible
aloop watch --initial --repo .

# Monitor a run with one short line per event
aloop watch aloop-x --format compact
```

- Positional run names limit events to matching run slugs.
- `--repo` can be repeated and defaults to the current directory. `--config` applies to each repository.
- `--only status` hides phase-only, `decision`, evidence, and network events.
- `--initial` writes a `snapshot` event for every run found on the first poll. Snapshots don't end `--once` or reset its idle timeout.

NDJSON is the default and the stable interface for scripts. Use `--format json` to select it explicitly. Use `--format compact` to show the local time, run name, change, and relevant details such as a verdict, stall reason, or PR URL. When watching multiple repositories, compact output prefixes each run name with its repository directory name. Compact lines are single-line, and free text (a stall reason, judge decision message, or scenario name) is cut to 120 characters. NDJSON keeps the full decision message and cuts stall reasons at 300 characters. Both formats emit the same events and respect the same filters.

```text
15:52:10 aloop-x  implement → gate  running
16:04:31 aloop-x  review  running → stalled  gate failed twice
16:20:02 aloop-x  publish  running → completed  APPROVED  https://github.com/o/r/pull/1
```

Each NDJSON event has a `type` and a UTC `at` timestamp.

| Type                         | Meaning                                                | `from` / `to`             |
| ---------------------------- | ------------------------------------------------------ | ------------------------- |
| `snapshot`                   | An existing run, included by `--initial`               | `null`                    |
| `appeared`                   | A run first seen after startup                         | `null`                    |
| `removed`                    | A previously seen run disappeared                      | `null`                    |
| `status`                     | Derived status changed. Carries the latest phase.      | Previous / current status |
| `phase`                      | A new phase or sub-phase started with no status change | Previous / current phase  |
| `decision`                   | A repeated-blocker judge decision or review override   | `null`                    |
| `evidence-started`           | The evidence phase began                               | `null`                    |
| `evidence-scenario-finished` | A selected scenario produced a receipt                 | `null`                    |
| `evidence-finished`          | The phase recorded its overall evidence result         | `null`                    |
| `network-lost`               | A new network incident was detected                    | `null`                    |
| `network-restored`           | Output indicated recovery after a network incident     | `null`                    |
| `usage-limit`                | An engine reported a usage limit                       | `null`                    |
| `timeout`                    | The idle timeout elapsed                               | Not applicable            |

Run events include `repo`, `name`, `status`, `currentPhase`, `phaseStartedAt`, `verdict`, `gateStatus`, `branch`, `prUrl`, and `runDir`. A stalled run includes only its phase and a reason cut to 300 characters. A timeout line includes `idleMs`.

Details worth knowing:

- If status and phase both change in one poll, you get a single `status` event.
- A `decision` event adds `decision` with `phase`, `round`, `outcome` (`repeated`, `not-repeated`, `skipped`, `failed-closed`, or `review-override`), and `message`, the same one-line summary the run log prints. Each recorded decision is reported once, after any `status` or `phase` event from the same poll. See [Repeated-blocker judge](judge.md#observability).
- Evidence events add `approvedSha`. A scenario event includes `receipt` and
  the final event includes `evidence`. The events are read from the saved
  manifest even if the phase finishes between polls. See [Evidence scenarios](evidence.md).
- Any event for a run with a recorded network incident carries the latest incident in `network`. Network events are emitted for it, and if that incident starts and recovers between polls, watch emits both events from its saved timestamps. Likewise, an event for a run with a recorded usage limit carries it in `usageLimit`, and `usage-limit` is emitted once per limit. `--only status` keeps `usage-limit` events.
- Reviewers and repair phases appear under their own names, including moves back to review or gate on later attempts.
- A phase that starts and finishes between polls may be missed. A change to `phaseStartedAt` alone emits nothing.
- Runs created before phase entries were recorded report the last non-skipped manifest phase (completed or stalled), with a null `phaseStartedAt`.

Exit codes: `0` for a `--once` event or a clean signal exit, `1` for startup errors, and `2` when `--timeout` elapses. Without `--once` or `--timeout`, the command streams until you stop it. A background caller can run `aloop watch --once --timeout 20m --only status --repo <repo>` and restart it after each event. That keeps the monitor idle between changes.

To avoid missing early changes, start `aloop watch --initial` before launching runs. You then get the initial state and all later events from one process.

## Replaying recorded evidence

```sh
aloop replay my-spec
aloop replay my-spec --json
```

`replay` rebuilds a run's history from what was recorded. It's read-only: it never calls an agent and never changes the run. The JSON timeline keeps each phase's status, input and output SHAs, verdicts, gate receipts, and prompt-verification result. The human view prints a one-line summary per phase. Use `--json` when you need the full evidence.

For each new-format agent entry, replay re-renders the saved template body with the exact saved variables and any operator note, then compares the SHA-256 of the result with `promptHash`. The outcome is `verified`, `mismatch`, or `unverifiable`. Older entries that didn't save their prompt inputs are `unverifiable`. Their hash alone is never treated as proof.

Replay also reports divergences, without failing just because evidence is old or was tampered with. These include a missing snapshot, an unavailable base commit or worktree, a configuration-hash mismatch, and a prompt-hash mismatch. It only reports what's available. It doesn't recreate a worktree, restore a commit, or re-run anything.

## Cancelling an active run

```sh
aloop cancel my-spec
aloop cancel my-spec --json
```

`cancel` works only on an active run. It stops the runner and its recorded command, including its process group where supported. For hermetic phases it also removes the named container and verifies that the runtime reports it gone. It then records `status: "cancelled"` and `cancelReason: "cancelled by operator"` and releases the run lock. When the [decision hook](decision-hook.md) is enabled, it also closes the run's open incidents with an `abandoned` resolution. If termination doesn't finish, the command fails and keeps the lock, so a process that's still running can't be mistaken for a cancelled one. If the process identity couldn't be verified when the lock was taken, cancel refuses to signal the process, keeps the lock, and reports that it has no verified identity. See [Process identity](platform.md#process-identity). The run directory, manifest, logs, and worktree are kept for inspection.

## Reconciling run outcomes

A run's `status` says how aloop stopped. It doesn't say what happened to the work afterwards: a `stalled` run's branch is often finished by hand and merged. `reconcile` reads each run's pull request and reports how it ended.

```sh
aloop reconcile                 # preview every run
aloop reconcile my-spec --json  # preview one run
aloop reconcile --yes           # record the outcomes
```

Without `--yes` nothing is written, and `--dry-run` asks for the same preview explicitly. With `--yes`, the outcome is added to `state.json` as `outcome`. `status`, the stall reason, `updatedAt`, and the manifest are left as they were, and `aloop status` adds an `outcome` line. When the [decision hook](decision-hook.md) is enabled, the run's open incidents are also closed.

| Outcome     | Recorded when                                                                                                                                                            |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `merged`    | The run's pull request merged, or the run's last commit is already on the remote-tracking base without a matching pull request.                                          |
| `closed`    | The run's pull request was closed without merging.                                                                                                                       |
| `abandoned` | No pull request exists, the run has been idle for `--abandon-after` days (default 14), and either it was cancelled or its branch is gone both locally and on the remote. |

Anything else is left unresolved with a reason: an open pull request, a recent run, a branch that still exists, or a branch whose pull requests don't carry the run's commits.

A matching branch name is never enough. `match.by` records what tied the pull request to the run:

- `pr-url`: the URL the run recorded when it published. `match.commits` still counts how many of the run's commits the pull request holds.
- `commit-sha`: the run's last commit, or all of its commits, are in the pull request.
- `rebased-commits`: every commit is there by author time and subject, as after a rebase. Each pull request commit counts for one run commit only, and a copy the run itself replaced by amending or rebasing isn't counted.
- `base-ancestor`: the commits are on the base branch.

A branch pull request that holds only some of the run's commits doesn't count. A squash merge still matches, because the pull request keeps its own commit list. Fetch first if you want the base-branch check to see recent merges; `reconcile` doesn't fetch.

Runs that already have an outcome are skipped; `--refresh` looks again. If a refresh finds the pull request open again, `--yes` removes the recorded outcome; incidents the earlier outcome closed stay closed. A lookup that fails leaves the outcome as it was. Active runs are always skipped, and the run stays locked while its outcome is written and its incidents are closed. A run that can't be read or written, or whose incidents can't be closed, is reported on its own and gets no outcome, so the next run tries it again; the others still are. Resuming a run removes its outcome.

### Findings a merged run still carried

A run that stopped with blocking review findings, typically at the round cap, may have been merged anyway. A run with no repair phase takes them from its latest changes-requested verdict. For each of those findings, `reconcile` compares the reviewed commit with what merged (the merge commit if it's local, otherwise the pull request's head):

- `unfixed`: the named file merged exactly as reviewed. A fix in another file, or an action outside the code such as a manual verification, isn't detected.
- `unclear`: everything else, including a changed file. The reason says whether lines near the finding changed. Deciding whether that answers the finding takes a reader.

Nothing is ever reported as fixed. The JSON output carries `reviewedSha`, `mergedSha`, and each finding's file, line, and text under `outcome.findings`, enough to file a debt entry or write an [`aloop-eval`](eval.md) case.

`reconcile` needs a publish backend that can list pull requests and their commits. The built-in GitHub backend can; see [Custom backends](publishing.md#custom-backends). It exits with 1 if any run couldn't be checked.

## Cleaning completed runs

```sh
aloop clean
aloop clean --older-than 14
aloop clean --older-than 14 --yes
aloop clean --older-than 14 --dry-run --json
aloop clean --yes --branches
```

`clean` considers only runs with derived status `completed` whose `updatedAt` (or `startedAt` if that's missing) is at least the given number of days old. The default is 30 days.

Before removing a candidate, `clean` acquires its run lock and checks eligibility again. It skips candidates with an active lock or a status change that makes them ineligible.

Without `--yes`, it previews the candidates and changes nothing. `--dry-run` asks for the same preview explicitly. With `--yes`, Git removes registered external worktrees that aloop created before aloop removes their run directories. Manually created checkouts and legacy checkouts with unknown ownership are preserved, including with `--force`. If another retained run uses an aloop-owned checkout, the checkout and its owner's run record are kept. If a worktree is already gone, aloop prunes stale Git metadata and removes the run directory. An existing unregistered directory is left in place.

Worktrees with uncommitted changes, including untracked files, and their run directories are kept by default. Commit or stash changes before retrying, or pass `--force` to discard them. Cleanup lists successful removals and failures separately. The exit code is 1 if any candidate fails, including with `--json`.

Pass `--branches` to also delete each removed run's local branch when its tip is merged into the base. Clean checks local and remote-tracking base branches, then asks the configured GitHub or GitLab backend for a merged request whose head contains the local tip. This also covers squash merges. A custom backend supports this check only if it implements the optional `mergedRequests` operation. See [Custom backends](publishing.md#custom-backends). Checked-out branches and branches without merge confirmation are kept. Forge lookup failures produce a warning and do not affect the exit code. If a branch can't be deleted after its run is removed, that counts as a failure, and the exit code is 1.

## Diagnosing local prerequisites

Doctor also checks every configured named agent, including specialized reviewers: whether it is resolvable, committed where worktrees can see it, and able to write artifacts. See [Named agents](agents.md#checking-your-setup). Agent warnings render as `⚠`, with an indented `→` hint and docs link. They keep `ok: true` and exit zero; the summary becomes `Doctor: OK (N warnings)`. JSON checks expose `warn`, `hint`, `docs`, and the diagnostic `code`.

```sh
aloop doctor
aloop doctor --config ./loop.config.mjs --json
```

`doctor` checks that:

- the configuration is valid;
- Git and Git worktree support are available;
- the executable exists for every agent engine your phases use;
- the configured backend passes its precheck, when the pipeline includes a publish phase.

It reports every check, so a missing engine or CLI shows up before a run reaches the affected phase. It exits with a failure if any check fails. GitHub checks `gh` authentication. GitLab checks `glab` authentication for the configured remote's host. Doctor reports a skip for pipelines without a publish phase and a warning for custom backends without a precheck.

## Checking static contracts

```sh
npm run typecheck
```

This runs TypeScript's strict, no-emit JSDoc check over the source, CLI, and test files. Use it after changing `src/types.d.ts`, JSDoc type imports, or any JavaScript the checker covers. CI runs it before the tests. See [Architecture and module boundaries](architecture.md#static-contracts) for who owns those contracts and how to opt out.
