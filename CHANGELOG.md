# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0/).

## [Unreleased]

## [0.18.0] - 2026-12-30

### Added

- `aloop reconcile` reads each run's pull request and reports whether the run was merged, closed or abandoned. It previews by default; `--yes` records the outcome on the run. For merged runs that stopped with blocking findings, each finding is reported as unfixed or unclear
- `aloop usage` shows calls, reported tokens and cost, usage limits hit with their reset times, and remaining account quota where it can be read, per engine, from saved runs
- Stalled and crashed runs keep the reason they stopped

### Changed

- When some calls report no usage, metrics now print the reported part with its coverage, such as `1200 (partial: 2 of 3 calls)`, instead of `?`

### Fixed

- Record Codex token usage, which Codex prints on stderr
- Keep the reset day of a usage limit that resets on another date

## [0.17.2] - 2026-12-30

### Fixed

- `--phases` now selects any configured or built-in phase by name and keeps each phase's settings. Before, custom phase names failed with `Unknown phase`, and built-in names lost their configured settings. A custom repair phase left out of the list is taken from the config, and a gate re-run is dropped when its gate is left out

## [0.17.1] - 2026-12-30

### Added

- Add a worked example of a pipeline built from custom phases, with its prompts and limits

## [0.17.0] - 2026-12-29

### Added

- Add an opt-in decision hook for stalled runs and ambiguous instructions

### Fixed

- Scope network-loss detection for `gemini` and `agy` to each engine's own error and failed result events (and plain-text lines), so assistant text, echoed prompts, and tool output no longer trigger false "network lost" states
- Acquire a run lock with `processIdentity: null` and a one-time warning when the OS process-identity probe fails, instead of refusing to start; competing runs are still blocked while the PID exists and `aloop cancel` still refuses to signal it
- Exclude `docs/evidence` from the published npm package
- Read runs concurrently in `aloop list` (preserving order) and poll process existence in `waitForProcessesToStop` without re-probing process identity on every poll (re-probing before reporting a process still alive)
- Fix `docs/architecture.md` to describe the macOS `proc_pidinfo` via `osascript` process-identity probe and `darwin-start:` format

## [0.16.2] - 2026-12-24

### Security

- Resolved known security vulnerabilities in transitive dependencies

## [0.16.1] - 2026-12-22

### Changed

- Contributing guidelines now ask contributors to open an issue rather than a pull request

### Fixed

- Reviewer verdict writing is now more robust

## [0.16.0] - 2026-12-18

### Added

- Added a native `opencode` engine
- Added engine fallback lists, so a run can take an ordered list of engines in configuration

### Fixed

- Fixed false network-loss reports triggered by Codex command output

## [0.15.0] - 2026-12-15

### Added

- `aloop watch` accepts `--format compact` for condensed output
- Agent guidance and usage skills for `aloop` and `aloop-eval`

### Removed

- `runOperationalCommand` is removed from the public `src/index.mjs` exports. Use `getRunStatus`, `listRunStatuses` or `listRuns`.

### Fixed

- The installer names its minimum supported Node.js version
- Eval gate types accept command entries
- Resolved ten tech-debt findings in `aloop`
- On Windows, retry saving run state for up to about 1.3 s when another process, such as `aloop watch`, has `state.json` open, instead of failing the run with `EPERM`
- On Windows, allow up to 20 s for the PowerShell process-identity probe and run it once per process, so a busy machine no longer fails a run with "this process identity is unavailable". A lock check whose probe fails now treats an owner whose PID still exists as alive, so another run cannot take over a live run's lock

## [0.14.4] - 2026-12-13

### Fixed

- Continue the run after Claude exits with status 1 only when auto mode has unchecked actions remaining

## [0.14.3] - 2026-12-10

### Fixed

- Report an engine usage limit, with its reset time, instead of a network loss. Codex and Claude usage-limit messages now print a notice, set the stall reason, appear in `aloop status` and `aloop inspect`, and emit a `usage-limit` watch event
- Stop reporting a network loss when an agent reads or prints text that quotes a network error, such as a test fixture. Codex diagnostics must start a line, and Claude tool results are no longer scanned

## [0.14.2] - 2026-12-09

### Added

- Record why an agent engine failed. A stalled agent entry's `failure.engine` now keeps the Claude result event (subtype, `is_error`, turn count, truncated result text, `terminal_reason`, permission-denial count and tool names, errors) and a redacted stderr tail, and `aloop status` and `aloop inspect` print a one-line `cause`

## [0.14.1] - 2026-12-08

### Added

- Report network loss and recovery during runs, show the incident in quiet heartbeats, run status, and `aloop watch` events, and include resume guidance on network-related stalls

## [0.14.0] - 2026-12-04

### Added

- Run scripted CLI evidence scenarios with local Git fixtures to verify review, recovery, publishing, and evidence receipts.
- Added an advisory evidence phase to aloop runs

### Changed

- No-worktree mode checks out the run branch and keeps evaluation JSON output clean

### Fixed

- Agents can write Git metadata in no-worktree mode
- When an artifact-only phase deletes its own run branch, the stall reason names the deleted ref without a misleading "advanced HEAD … to null" line

## [0.13.4] - 2026-12-01

### Fixed

- Parallel runs in the same repository no longer stall each other: review and other artifact-only phases stop only when their own run branch or a tag changes; other branches and remote refs moved by concurrent runs are ignored with a warning

## [0.13.3] - 2026-11-29

### Fixed

- Remove hermetic containers after timeouts, cancellation, and interrupted runs
- The runtime launcher keeps its host environment
- Containers keep the image's default `PATH`
- Keep manual worktrees and checkouts still used by retained runs when cleaning up
- Clear stale judge decisions and unresolved findings on review reruns
- Record failed verdict parsing as an engine attempt
- Keep usage budgets enforceable across resume
- Verify that published GitHub and GitLab requests are open
- Reusing a branch after its request closed creates a new request
- Check repository refs after artifact-only agents
- Remove the snapshot's origin remote
- Validate round limits, timeouts, and worktree settings
- Show structured setup and gate commands in dry-run output
- Report the same lock-aware statuses from the CLI and API
- Doctor checks the selected publish backend when the pipeline publishes
- Keep generated eval files out of fixture commits

## [0.13.2] - 2026-11-29

### Added

- The docs site now publishes `llms.txt`, an index of every page for coding agents, through docs theme 0.5.0

### Fixed

- The docs site sidebar is now flat; pages no longer appear nested under `..` › `docs`

## [0.13.1] - 2026-11-25

### Added

- `aloop clean --force` allows discarding worktree changes
- `--branches` also deletes merged local branches, including squash merges confirmed by GitHub or GitLab

### Changed

- `aloop clean` now keeps dirty worktrees and their run directories by default

### Fixed

- `aloop clean` removes run records for missing worktrees and prunes stale Git metadata
- `aloop clean` lists failures separately and exits with code 1 when cleanup fails

## [0.13.0] - 2026-11-25

### Changed

- Aloop reviews are now routed according to the risk of the diff being reviewed

### Fixed

- Aloop run worktrees now install dependencies before the run starts

## [0.12.4] - 2026-11-23

### Changed

- Internal maintenance and tooling updates

## [0.12.3] - 2026-11-21

### Added

- Named phase agents: native Claude/agy selection, best-effort Gemini delegation, Codex/custom Markdown inlining, shared doctor/preflight diagnostics, and manifest evidence
- Optional BYO repeated-blocker judges using System One HTTP/command transports, generic command and function protocols, fail-closed stalls, and a documented Decider GGUF command shim. Repeated findings can be explicitly continued with a gate-backed, auditable publish override
- Every judge decision (repeated, not repeated, skipped, failed closed) and review override now logs one line, which quiet mode prints, and `aloop watch` emits it as a `decision` event. Skipped decisions are recorded as judge manifest entries. Run and aggregate metrics count repeated-blocker stalls, failed-closed stalls, and review overrides separately
- Per-phase engine descriptors may now inherit omitted fields from `default` (or `review` for specialized reviewers), with validation and resolved-engine visibility in run headers and `aloop inspect`

### Changed

- `aloop doctor` identifies Windows engine resolutions as executables, cmd shims, or PowerShell shims
- Same-engine phase entries now retain the base model and effort instead of dropping them; entries that select another engine still do not inherit vendor-specific values
- The default judge `minProbability` is now `0.9` (was `0.7`). Calling a new finding a repeat hides a real bug, which is worse than missing a repeat. On a labelled sample of aloop findings, Decider 4B at `0.9` cut false repeats from 8% to 4%, and recall dropped from 75% to 63%
- `aloop watch --once` without `--only status` now also exits on a judge `decision` event, so a script waiting for a stall or completion may wake earlier. Pass `--only status` to wait for status changes only
- The `stalls` line in `status` and `metrics` output is omitted when a run has no judge stalls or review overrides, instead of printing all zeros

### Fixed

- Send Codex and Claude prompts through stdin so Windows npm command shims do not truncate multi-line prompts or discard subsequent engine flags. Windows command shims now reject unsafe prompt-like arguments, and writer agents can access linked-worktree Git metadata required to commit. Codex's Windows sandbox still cannot commit in a linked worktree, so on Windows the runner commits a successful Codex writer phase's changes (recorded as `runnerCommit` in the manifest); adapters opt in with `runnerCommits: true`
- Resuming a repeated-blocker stall with `--on-repeat continue` now overrides the pending round without spending another repair or review round
- `--on-repeat` without a configured judge now reports how to configure one
- Judge and review-override bookkeeping no longer inflates review attempts, stall rates, or phase and total durations; separate judge metrics remain
- Watching a run tolerates a lock owner disappearing during lock release
- The Decider recipe now names the right package, `decider-ai[gguf]`
- Judge entries written before `action` was recorded no longer show `→ stall` when the round cap, not the judge, stopped the loop on a not-repeated entry
- `--engine` no longer pairs a name-less phase entry's model and effort with a different engine. When the switch moves the entry's base to another engine, those settings are dropped and logged

## [0.12.2] - 2026-11-17

### Changed

- Internal maintenance and tooling updates

## [0.12.1] - 2026-10-29

### Added

- Git-style `aloop help` for viewing command manuals and guides
- Named versions
- Per-command help for `aloop` commands

## [0.12.0] - 2026-10-28

### Added

- Run phases as named CLI agents
- Resolve engine settings for each phase individually
- Detect repeated review blockers, with an optional bring-your-own judge to decide whether a blocker is a repeat
- Log judge decisions and stall metrics, and emit judge events to watch output

### Fixed

- Default the judge `minProbability` to 0.9
- Address follow-up issues in repeated-blocker judge handling
- Drop a phase's stale model and effort settings when `--engine` switches vendor

### Security

- Resolve a high-severity Dependabot alert by updating nanoid in the docs site

## [0.11.0] - 2026-09-30

### Fixed

- Selected phase rerun on resume no longer requires a note

## [0.10.0] - 2026-09-28

### Added

- Print package version with `--version` flag
- Record the current run phase at entry
- Specialized review roles with aggregate clearance
- New `run watch` command for monitoring runs
- `--quiet` mode with phase transitions and periodic heartbeat output

### Fixed

- Corrected review group metrics, permissions, and isolation
- Prevented stale repair baselines from skipping address rounds
- Improved argument and fixture type checking for watch command
- Isolated watch command arguments from other commands

## [0.9.0] - 2026-09-22

### Added

- Native Windows (PowerShell, no POSIX shell) support
- Runtime preset activation
- Run replay evidence

### Fixed

- Windows PATH handling to preserve System32 directories
- CI type checking and Windows PATH stripping
- Shell selection and key binding coupling on Windows
- Clarified error messages for ungated publish failures
- Fixed type contract for replay command output

## [0.8.4] - 2026-09-20

### Fixed

- Nested repair baselines are now properly cleared when rerunning reviews
- Resume commit checks are now correctly skipped during dry runs
- Resume of existing commits now works correctly in read-only working directories
- Model and engine flags are now handled correctly

## [0.8.0] - 2026-09-20

### Added

- Eval harness for running code across multiple models
- JSDoc type checking for validation
- Live TUI renderer for interactive aloop runs
- aloop init command for project initialization
- Guided resume capability to repair failing gates

### Changed

- TUI renderer now runs even with --yes flag

### Fixed

- JSDoc type contracts bound to production boundaries
- Fixed TUI rendering performance with diff-stat caching
- Resume repair and downstream attestation restored

## [0.7.0] - 2026-09-18

### Added

- **Gemini engine.** `gemini` joins `claude`, `codex`, and `agy` as a built-in
  engine. Any phase can run on the Gemini CLI via `engines.*.name = 'gemini'` or
  `--engine gemini`. Headless phases run with `--approval-mode` (`plan` when
  read-only, `yolo` when writing), `--skip-trust` so a fresh worktree is
  trusted, and `--output-format stream-json` so long phases stay watchable.
  Gemini has no reasoning-effort flag, so a configured `effort` is ignored for
  it.

## [0.6.2] - 2026-09-16

### Fixed

- Resolve Windows executables to correct on-disk casing

## [0.6.0] - 2026-09-14

### Added

- **Publish attestation.** The loop records the exact reviewer-approved commit
  SHA and refuses to publish until a gate-backed review approval covers the tree
  being shipped. Any mutation that lands after approval is re-gated, and the
  approval is preserved across a resumed publish/PR phase.
- **Driver-owned publishing.** The driver, not the agent, performs the push and
  pull-request/publish step. Publishing is bound to the configured remote,
  retries are bounded, and PR descriptions are validated before use.
- **GitLab publish backend.** Publishing can target GitLab in addition to
  GitHub, selected through the publish backend configuration.
- **Operational run commands.** `list`, `status`, `inspect`, `metrics`,
  `cancel`, `clean`, and `doctor` inspect, cancel, clean up, and diagnose
  persisted runs, each with `--json` output for scripting.
- **Run budgets.** Optional `budget` ceilings (`tokens`, `usd`, `wallClockMs`)
  are enforced cumulatively across a run, including review rounds and repairs.
  The runner stalls at the next phase or repair boundary when a limit is
  reached and records the usage in the manifest; budget stalls are resumable.
- **Per-phase least privilege.** Phases declare a permission kind
  (`read-only`, `write-worktree`, `publish`). Read-only phases run against
  isolated source snapshots with artifact-only writes scoped to the run
  directory.
- **Opt-in hermetic phase execution** to isolate a phase from ambient
  environment and network state.
- **POSIX command shell configuration and Windows (Git Bash) support**, so runs
  work across POSIX shells and on Windows.

### Changed

- Renamed the `git` phase and its prompt to `pr-description`, reflecting its
  narrowed responsibility now that publishing is driver-owned.
- Configuration now lints the phase order and rejects orderings that would
  break the publish attestation boundary.

### Fixed

- Make the config-import cache-buster collision-proof.
- Sync the work-item preset's verdict schema rules with the runner.
- Handle a failed Windows timeout teardown and isolate POSIX tests from
  Windows CI.

## [0.5.2] - 2026-09-13

### Changed

- Internal maintenance and tooling updates

## [0.5.1] - 2026-09-13

### Changed

- Internal maintenance and tooling updates

## [0.5.0] - 2026-09-12

### Added

- Config-registered engine adapters for customizing loop execution environments
- Worktree setup with automatic no-op detection
- Lean prompts and work-item preset templates
- Optional task input parameter to decouple from work-item operations
- Complete configuration overrides for flexible behavior customization
- Audited resume engine overrides for workflow control
- Configurable base branch support for multi-branch operations
- Per-phase commits with configurable AI model and effort levels

### Fixed

- Standalone public package history export
- Task context inclusion in AI review prompts
- Piped input safety with explicit confirmation requirements
- Worktree stability on dirty git states
- Wiki commit preservation with cron scheduling
- Output streaming for long-running phases to prevent false hang detection

---

## Pre-extraction history

History from before the standalone extraction (changesets format), preserved for reference.

## 0.4.6

### Patch Changes

- 1eac189: Fix the `agy` engine adapter so it works in the loop's headless runs. Pass
  `--dangerously-skip-permissions` — agy has no non-interactive `auto` permission
  mode, so without it agy auto-denies the first command tool and exits 0 having
  done nothing, and the phase is wrongly marked complete. Also switch agy to
  `--output-format stream-json` with a renderer for its `init`/`step_update`/
  `result` events, so a multi-minute phase streams readable progress instead of
  buffering every byte until exit and looking like a hang.

## 0.4.5

### Patch Changes

- 35b961b: Stall the git phase deterministically when the worktree is dirty.

  The `git` phase pushes and opens a PR and is forbidden from committing, yet it ran as an unbounded agent. When an earlier phase left the tree dirty, the agent — told the tree was already clean — improvised an uncommittable "fix" and spun until its per-command timeout. The runner now asserts a clean worktree before any phase flagged `requiresCleanTree` (the built-in `git` phase) and stalls with the offending paths instead, and the git prompt tells the agent to stop and report rather than reconcile a dirty tree. The check is worktree cleanliness only: unresolved review findings deliberately do not block, so a clean tree with open findings can still be resumed through `docs` and `git`.

## 0.4.4

### Patch Changes

- c522a34: Allow `aloop --config <path>` to load an external loop configuration,
  including as a complete configuration override when resuming a run.
- c88fce3: Stop asking agents to commit wiki work items, move new work items to `IN PROGRESS`
  at the start of implementation, and constrain loop status instructions to the
  supported `TODO`, `IN PROGRESS`, `UNDER REVIEW`, and `DONE` values.

## 0.4.3

### Patch Changes

- a5540e2: Allow `aloop --config <path>` to load an external loop configuration,
  including as a complete configuration override when resuming a run.
- 0b74814: Checkpoint the owed repair when a review hits the round cap.

  Previously, a `CHANGES_REQUESTED` verdict on the final allowed round was not recorded as a pending repair, so the last review's findings were left unaddressed with no checkpoint. Resuming with a raised `--max-rounds` then started with a fresh review of the identical tree instead of running the `address` phase, burning a review round re-discovering the same findings. The repair is now checkpointed at the cap, so a resume runs the owed `address` phase before re-reviewing. Resuming without raising the cap stays a clean no-op.

- 4800fb5: Add an explicit `--override-engine` option to move a resumed run to a different
  agent executable while recording the change in run state and phase logs.

## 0.4.2

### Patch Changes

- 97de439: Checkpoint the owed repair when a review hits the round cap.

  Previously, a `CHANGES_REQUESTED` verdict on the final allowed round was not recorded as a pending repair, so the last review's findings were left unaddressed with no checkpoint. Resuming with a raised `--max-rounds` then started with a fresh review of the identical tree instead of running the `address` phase, burning a review round re-discovering the same findings. The repair is now checkpointed at the cap, so a resume runs the owed `address` phase before re-reviewing. Resuming without raising the cap stays a clean no-op.

## 0.4.1

### Patch Changes

- a091002: Stop Claude phases from stalling silently.

  - Run the Claude engine in `auto` permission mode instead of `acceptEdits`. A non-interactive `claude -p` run has nobody to answer a permission prompt, so under `acceptEdits` every Bash call was denied and the implement, gate-repair, docs, and git phases could not build, test, or commit.
  - Ask Claude for `stream-json` output and render it to readable progress lines. `--output-format text` withheld every byte until the process exited, so a phase that ran for half an hour was indistinguishable from one that had hung.
  - Raise the default per-command timeout from 30 to 60 minutes; a real implement phase routinely runs past the old cap and was killed mid-edit.

## 0.4.0

### Minor Changes

- 8f2421f: Add `--base-branch` to build and PR a run on top of another branch, for stacked PRs.

## 0.3.0

### Minor Changes

- 903d17c: Allow loop engine configuration to select an optional model and reasoning effort
  per phase, preserve those effective settings when a run resumes, and display
  them in dry-run output and phase logs. Existing string-based engine settings
  remain supported.
- 903d17c: Commit implementation, repair, and documentation phases independently and use
  review commit SHAs to resume incremental verdict rounds.

## 0.2.0

### Minor Changes

- 3eb19c2: Add `@syntax-syllogism/aloop`, an engine-agnostic agentic loop runner.

  `aloop` drives a work item through implementation, a deterministic gate, a
  capped review/repair loop, a documentation pass, and the git workflow, stopping
  at an open pull request. Control flow, iteration caps, and exit conditions live
  in the driver; agents only supply judgment.

  - Engine adapters for `claude`, `codex`, and `agy`, selectable per phase, so the
    reviewer can run on a different model family than the implementer.
  - Phases are declared as a flat list and folded into a loop: a verdict phase
    absorbs the repair phases after it and the gate before it.
  - The review phase emits a machine-readable verdict. Parsing fails closed, and
    the loop will not exit on approval while the gate re-check is red.
  - Runs are isolated in a `git worktree`, with logs, verdicts, and resumable
    state under `.loop/runs/<slug>/`.
  - Only the `git` phase commits; earlier phases leave work uncommitted in the
    worktree, so the reviewer reads the working tree rather than a branch range.
  - `remote` selects the push target and is validated before the run starts,
    rather than assuming `origin` in repos with several remotes.
  - Prompts ship with the package and are overridable per phase from
    `.loop/prompts/` in the consuming project.
