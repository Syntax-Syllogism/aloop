---
title: Architecture and module boundaries
description: How aloop separates CLI composition, phase execution, policy, reporting, and worktree lifecycle concerns.
---

# Architecture and module boundaries

The driver controls the workflow deterministically. Configured agent CLIs supply the judgment. Other guides cover the public CLI, configuration, phase contracts, and saved run artefacts. This page covers the source-level boundaries behind them.

## Pipeline orchestration

`src/pipeline.mjs` is the composition root. It splits `runLoop` into named steps (`resolveRunConfig`, `resolveRunIdentity`, `resolveAgentSettings`, `prepareWorktree`, `startRenderer`, and `reportRun`), builds the shared run context, and wires up the operations that execute phases. It also holds the remaining gate, publish, setup, and budget operations.

`src/phase-helpers.mjs` holds the shared phase helpers imported by `src/pipeline.mjs`, `src/agent-invocation.mjs`, and `src/evidence-phase.mjs`: `fileExists`, `tee`, `networkError`, `phaseInvocation`, `gitMetadataDirs`, `gitMetadataMount`, `manifestEntry`, and `recordManifest`. It depends only on Node built-ins and `src/hermetic.mjs`.

`src/agent-invocation.mjs` runs agent phases: engine fallback chains, disposable source snapshots for read-only phases, prompt and persona resolution (`resolveAgentPrompt`), command execution (`executeAgentCommand`), post-run checks and manifest recording (`checkAgentOutcomeAndRecord`), runner commits, and `CheckoutBranchError`.

`src/evidence-phase.mjs` owns the stateful evidence phase workflow: scenario selection (`selectEvidence`), resume and reset handling for interrupted or re-run evidence commits, receipt progress entries, and invoking `src/evidence.mjs`.

None of `src/phase-helpers.mjs`, `src/agent-invocation.mjs`, or `src/evidence-phase.mjs` imports `src/pipeline.mjs`. Both phase modules import the shared helpers directly from `src/phase-helpers.mjs`, and `src/evidence-phase.mjs` imports `CheckoutBranchError` and `runAgent` from `src/agent-invocation.mjs`. Keep that direction: a new dependency from any extracted module back to `pipeline.mjs` creates an import cycle.

`src/runner.mjs` owns the phase workflow. Given normalized phase descriptors and injected operations, it handles:

- phase selection and skipping on resume;
- interactive confirmation;
- clean-tree and publishing guards;
- retries, and verdict and standalone-gate repair rounds;
- checkpoints, and completion or stall reporting.

Because this control flow doesn't depend on the concrete operations, you can change the workflow through descriptors without touching CLI setup or persistence.

## Deterministic policy

`src/policy.mjs` holds decisions that must not be left to an agent prompt:

- whether a configured phase can be skipped interactively;
- agent-phase postconditions: a clean tree, `HEAD` advanced or unchanged as required, and a repair rebuttal when one is required;
- the publication attestation, which ties the current `HEAD` to a passing gate and an approved review, or to a recorded repeated-blockers override.

The user-facing rules and failure behavior live in the [loop guide](loop.md#phases) and [Publishing](publishing.md). Treat those as the source of truth when you change a workflow contract.

## Commands, terminal, and worktrees

`src/command.mjs` runs child processes. It captures output, terminates on timeout, tracks active processes (recording each child's OS process identity next to its PID), and resolves executables per platform. See [Platform support](platform.md).

`src/log-writer.mjs` is the serialized log appender. `createLogWriter(path)` chains every append onto one promise, so text written before a gate or setup command resolves is already in the file. `close()` waits for pending writes and rethrows the first failure.

`src/reporter.mjs` handles everything the terminal sees: progress banners, phase and summary formatting, confirmation input, and the final report. It doesn't decide which phases run. Its `banner` and `log` calls go to whichever renderer is active, so other renderers plug in without `runner.mjs` or `pipeline.mjs` knowing which one is live:

- `src/tui.mjs` is the live dashboard described in the [loop guide](loop.md).
- `src/quiet.mjs` is the [quiet mode](loop.md#quiet-mode) renderer. It drops raw engine, gate, and setup output and prints phase transitions, `log` lines, and a periodic heartbeat.

`pipeline.mjs` picks at most one alternate renderer per run (quiet wins over the TUI) and stops it before the final `report`, which is always plain text.

`src/network.mjs` detects lost connections in engine, setup, and gate output. `detectNetworkSignal` is pure and matches one pattern table covering Codex, Claude, and generic forms, and it ignores known false positives. Codex phases use only the anchored Codex network patterns because `codex exec` interleaves diagnostics with tool output. Other sources still use the generic patterns. Ordinary stdout output and the Codex model message header on stderr can mark a connection as restored. `detectUsageLimit` recognizes Codex, Claude, and opencode usage-limit messages and the reset time they name. `createNetworkMonitor` is fed every output line from each phase command. For structured JSON events it inspects only each engine's diagnostic events — Claude `system`, `api_error`, `error`, and `is_error: true` results; opencode `error` events; Gemini `error` events and non-`success` results; and agy non-`SUCCESS` `result` events — so assistant text, thinking, echoed prompts, and tool output can't raise a network incident or a usage limit. Codex, gate, and setup output check the string fields of JSON events but skip tool calls and tool results. Plain-text lines are still checked. It records an engine usage limit in `state.usageLimit`, and a usage limit takes precedence over a network incident in the failure reason. It prints the first notice of an incident, records `state.network`, and supplies the failure reason and the quiet heartbeat's network status. It reports only and never retries or pauses a command.

`src/worktree.mjs` plans and creates worktrees and validates them on resume. It checks a saved worktree through Git instead of quietly substituting another checkout. With `worktrees: false` it instead checks out the run branch in the current checkout: it refuses a dirty checkout on a fresh start, and resumes or switches back to the run branch only when that is safe. See [Isolation and state](loop.md#isolation-and-state) and [Run state and recovery](run-state.md).

## Static contracts

The runtime is ESM JavaScript. `tsconfig.json` runs TypeScript in strict, no-emit mode, checking JSDoc across the production modules, CLI, and tests. Shared contracts live in `src/types.d.ts`. Import them in JSDoc with `import('./types.js')`. This adds no runtime dependency and no output.

Use the shared contracts for values that cross a module boundary: a phase descriptor, adapter, resolved configuration, run state, manifest entry, or review verdict. Keep local shapes local, and don't grow the shared file ahead of need. Files marked `// @ts-nocheck` are deliberately outside the checker while they're typed step by step. Don't remove the marker unless the file passes the strict check. `test/type-contracts.test.mjs` checks the contracts with valid examples and expected invalid assignments.

Run `npm run typecheck` after changing the shared declarations, JSDoc imports, or a checked file. CI runs it before the tests.

## Related modules

These modules support the orchestration layer:

- `src/config.mjs`: configuration normalization
- `src/hermetic.mjs`: hermetic runtime policy
- `src/adapters.mjs`: agent adapters, including each adapter's named-agent support (`agentSupport`)
- `src/agents.mjs`: named-agent definitions (lookup, frontmatter parsing, inline prompt wrapping) and the setup diagnostics shared by `doctor` and runs. See [Named agents](agents.md).
- `src/git.mjs`: Git operations. `classifyRefChanges` sorts the refs that changed during an artifact-only phase into blocking changes (the run's own branch and tags) and ignored changes (every other ref). `src/agent-invocation.mjs` applies it in `runAgent`, not `policy.mjs`. See [Isolation and state](loop.md#isolation-and-state).
- `src/operational-context.mjs`: resolves the repository root and runs directory for operator commands. It loads configuration with `loadConfig` when validation is requested, and otherwise uses a lenient loader that falls back to defaults only when no config file exists.
- `src/watch-format.mjs` is the `aloop watch --format compact` renderer (`formatWatchEvent`). It formats the events that `src/run-read.mjs` produces and doesn't change them, so NDJSON output and the event contract stay the same. See [Watching runs](operations.md#watching-runs).
- `src/operations.mjs` exports the operator commands. `src/run-read.mjs` supplies the lock-aware read model for library callers (`getRunStatus`, `listRunStatuses`, `listRuns`). The CLI's `runOperationalCommand` lives in `bin/loop.mjs` and isn't a package export. `src/run-control.mjs` handles cancellation, `src/run-clean.mjs` handles retention and cleanup, and `src/operational-setup.mjs` owns `init` and `doctor`. `src/run-lock.mjs` shares lock reading and liveness with `state.mjs`; a PID counts as live only when its recorded process identity matches. A lock with an unverified identity (`null`, or a legacy `darwin:` record) counts as live while its PID exists, and cancel never signals it. See [Operational run commands](operations.md).
- `src/publish.mjs`: the publish use case, the GitHub backend, and backend resolution. `src/backends/gitlab.mjs` holds the bundled GitLab backend and `glab` transport. See [Publishing](publishing.md).
- `src/evidence.mjs`: the evidence phase's pure and host-side helpers: plan normalization, scenario execution and receipts, summary-manifest validation, and the scoped evidence commit. `src/evidence-phase.mjs` (`runEvidence`) drives it. See [Evidence scenarios](evidence.md).
- `src/decision-hook.mjs`: opt-in incident spool adapter (`decisionHook` config), redacting run failures and gate dead ends using `src/failure.mjs`, consulting the configured inbox CLI (`rules --json` and `learnings`), idempotent JSONL event/resolution records, and attempt-bound `resume-run`/`abandon-run` choices. `src/runner.mjs` and `src/pipeline.mjs` call it at stall/failure exits; `src/run-control.mjs` closes open incidents on cancel. See [Decision hook](decision-hook.md).
- `src/prompts.mjs`: prompts
- `src/state.mjs`: durable state
- `src/process-identity.mjs`: the OS identity of a process (Linux boot ID and start time, macOS start time in seconds and microseconds from `proc_pidinfo` through `osascript` in `darwin-start:<seconds>:<microseconds>` format, Windows PowerShell start ticks), or `null` when it can't be read. Older `darwin:` records without microseconds are treated as unverified. The run lock, active-command record, and cancellation use it to separate a live process from a reused PID. See [Concurrent-run protection](run-state.md#concurrent-run-protection).
- `src/review-routing.mjs`: `reviewRouting` normalization and the per-round risk assessment (file count, changed lines, binary changes, sensitive globs) that selects the reviewer tier. See [Risk-based review routing](loop.md#risk-based-review-routing).
- `src/verdict.mjs`: review verdicts and the unanimous aggregate across a reviewer group
- `src/judge.mjs`: repeated-blocker judge transports, request building, and answer validation. `runner.mjs` decides when to call it. It also classifies recorded judge entries (`judgeOutcome`) and formats their one-line summary (`describeJudgeEntry`). The run log, `aloop watch`, and metrics share these, so their wording and outcome labels match.

`src/help-topics.mjs` sits outside the orchestration layer. It backs `aloop help`: it lists commands and guides, assembles each command manual from the `##` sections of the guides listed in `COMMAND_MANUALS`, and rewrites links between guides into `aloop help` references. It reads `docs/` at runtime, so `docs/` must ship in the npm package (`package.json` `files`). Renaming or removing a heading that a manual maps to changes that manual's output, and `test/help-topics.test.mjs` checks that the mapped sections exist. See [Agentic loop runner](loop.md#in-cli-documentation).

Before you change a contract that users can see, read the matching guide:

- [Agentic loop runner](loop.md): configuration, phase descriptors, prompts, manifest.
- [Repeated-blocker judge](judge.md): judge configuration, the System One and generic protocols, and the stall and override contract.
- [Hermetic phase execution](hermetic.md): runtime wrapping, mounts, network policy, environment forwarding, snapshots.
- [Run state and recovery](run-state.md): state, locking, resuming.
- [Decision hook](decision-hook.md): incident and resolution record schemas, inbox consultation, and failure isolation.
- [Publishing](publishing.md): PR description and publish guarantees.
- [Evidence scenarios](evidence.md): scenario configuration, the summary-manifest contract, and the environment passed to scenario commands.
- [Operational run commands](operations.md) and [Cost and quality metrics](metrics.md): tools that read saved runs.
