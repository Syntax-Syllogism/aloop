---
title: Cost and quality metrics
description: Inspect saved-run usage, convergence, and reviewer measurements.
---

# Cost and quality metrics

aloop computes measurements on demand from the phase entries in each saved `manifest.json`. There's no separate aggregate database or rollup file. That means you can inspect a run after it stalls, and the read-only commands still work if your current pipeline configuration is no longer valid.

## CLI commands

These commands are read-only. They use the configured `runsDir` (default `.loop/runs`) and never modify a run:

```sh
aloop status <name>
aloop inspect <name> [--json]
aloop list [--metrics] [--json]
aloop metrics [--json]
aloop usage [repo...] [--days <n>] [--live] [--json]
```

- `status` shows one run's status, phase, duration, token and cost totals, and reviewer catch rate.
- `inspect` adds the saved manifest phase entries.
- `list` shows saved runs. Add `--metrics` for duration, token, and cost columns, or per-run metrics in JSON.
- `metrics` aggregates every saved manifest.
- `usage` groups the engine calls in saved manifests by engine. See [Engine usage ledger](#engine-usage-ledger).

Without `--json`, each command prints a compact summary. Add `--json` when a script needs the full result.

Pass `--config` to point at a non-default `runsDir`. These commands read only that setting, so they still work when the same config has an invalid or incomplete pipeline definition.

## What the metrics mean

Per-run JSON contains `total`, `phases`, `convergence`, `reviewer`, and `stalled`. `phaseMetrics` is an alias of `phases`. Each phase summary has entry and attempt counts, completed and stalled counts, `stallRate`, `durationMs`, `tokens`, and `cost`.

- `total.durationMs`: the sum of all non-skipped phase actions, gates included. Judge and `review-override` entries are excluded.
- `total.tokens` and `total.cost`: the sum of reported usage from engine invocations. A reviewer invocation with a missing or malformed verdict still contributes any reported usage.
- `total.usageCoverage`: how many entries could report usage, and how many reported tokens and cost, as counts and fractions. Each phase summary has its own `usageCoverage`.
- `total.reportedTokens` and `total.reportedCost`: the sum of whatever was reported, even when some calls reported nothing. It's `null` only when none did. Read it with the coverage beside it. Token and dollar budgets ignore it and still use `tokens` and `cost`.
- `convergence.roundsToApproval` (also `roundsToConverge`): the first review round with an `APPROVED` verdict. The object also says whether the run converged, how many review rounds were observed, and the distribution of approval rounds.
- `reviewer.catchRate`: the fraction of review rounds with `CHANGES_REQUESTED`. `findingsCleared` is the drop in blocking findings between adjacent review rounds. `findingsClearedPerRound` divides that by the number of repair rounds.
- `stalled`: the phases with at least one stalled entry.
- `judge`: activity from the [repeated-blocker judge](judge.md). `decisions` counts judge manifest entries. `repeatedBlockerStalls` and `failedClosedStalls` count judge entries that stalled the review because the blockers repeated or because the judge failed (it fails closed). `reviewOverrides` counts `review-override` entries, where a repeat was continued with unresolved findings instead of stalling. The human-readable `status` and `metrics` output prints these on a `stalls` line once a run has at least one judge stall or review override.

The cross-run `metrics` output adds `runs`, aggregate phase summaries, `convergenceRate`, average rounds to convergence, distributions, reviewer and judge totals, and `runMetrics` (each run's metrics).

The manifest marks engine attempts with `engineInvoked`. Usage coverage excludes housekeeping entries such as user quits, clean-tree stalls, publishing, completion on resume without an agent, aggregate verdicts, and judge decisions. None of them carry model usage, so counting them would turn an otherwise complete token or cost total into `null`. Judge and review-override entries are excluded from phase entries, attempts, completed, stalled, skipped, stall rates, and durations, and from total duration. Their activity remains in the separate judge metrics.

## Unknown usage

Usage is best-effort and works with any engine. An entry contributes to a token or cost sum only if it has a finite numeric value. If no applicable entry reports a value, or any applicable entry is missing one, that total is `null` instead of an estimate. A cross-run total is `null` if any run lacks a complete total. `durationMs` is reported regardless of usage, and `usageCoverage` shows how much was reported.

The human-readable commands never print a partial sum as a total. When a total is `null`, they print the reported part with its coverage, such as `1200 (partial: 2 of 3 calls)`, or `unreported (0 of 3 calls)` when no call reported. A cross-run total that's `null` only because a run made no engine calls has every call reported, so it prints as a plain number. Other unknown values print as `?`.

aloop doesn't estimate usage. It has no price table, so a call whose engine reports no cost has none.

## How usage is captured

An adapter can return numeric `tokens` and `cost` from its renderer's `usage()` method, or from an adapter-level `usage()` if it has no renderer. The runner copies them onto the agent phase's manifest entry. A custom adapter should leave out any value it can't report, not estimate it.

The built-in JSONL renderer reads tokens from any of these:

- `tokens`, `total_tokens`, or `totalTokens`
- `input_tokens` plus `output_tokens`
- `prompt_tokens` plus `completion_tokens`

It reads cost from `cost`, `total_cost`, `totalCost`, or `total_cost_usd` on the event, on its `usage`, or on its nested `result.usage`. The last recognized value wins, so an engine's final cumulative event should be the authoritative one.

An adapter-level `usage()` receives `{ stderr }`, the tail of the run's stderr, for engines that report there.

What the built-in engines report differs, so don't compare token counts across engines as if they measured the same thing:

| Engine     | Tokens                                                                   | Cost                             | Remaining quota                        |
| ---------- | ------------------------------------------------------------------------ | -------------------------------- | -------------------------------------- |
| `claude`   | `input_tokens` plus `output_tokens`; cache reads and writes are left out | `total_cost_usd`, at list prices | Its `rate_limit_event`, saved per call |
| `codex`    | The `tokens used` footer: uncached input plus output                     | Not reported                     | Its session logs                       |
| `agy`      | `input_tokens` plus `output_tokens`                                      | Not reported                     | `agy usage --json`                     |
| `gemini`   | Its `stats` token counts                                                 | Not reported                     | Not exposed                            |
| `opencode` | Input, output, and reasoning, summed over turns                          | The sum of each turn's `cost`    | Not exposed                            |

A cost is the engine's own figure. On a subscription it isn't what you're billed. Calls saved before an engine's usage was captured stay unreported.

## Engine usage ledger

`aloop usage` shows, for each engine, the number of calls, reported tokens and cost with their coverage, the usage limits hit with their reset times, and the remaining account quota where one can be read. It's derived from saved manifests each time, so `aloop clean` removes the history of the runs it removes. The repeated-blocker judge isn't counted.

```sh
aloop usage                          # this repository's saved runs
aloop usage ../app ../lib --days 7   # several repositories, last seven days
                                     # (paths into one repository count once)
aloop usage --live                   # also run `agy usage --json`
aloop usage --json
```

Quota is an account-wide reading taken at the time printed beside it, not a live figure:

- `claude`: the latest reading saved with a call in the listed runs. `--days` limits the calls counted, not the quota reading: an engine with a reading is listed even with no call in that window.
- `codex`: the latest reading in the ten most recently written session logs under `CODEX_HOME` (default `~/.codex`). If none of those has one, older logs are searched, up to 100 in all. Their format is internal to Codex, so a Codex update can stop this from working, in which case no reading is shown.
- `agy`: read only with `--live`. If that read fails, the line says the live reading is unavailable.

A window whose reset time has passed is shown as reset since the reading. The ledger only reports. It doesn't change which engine a phase uses.
