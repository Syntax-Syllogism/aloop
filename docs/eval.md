---
title: Evaluation harness
description: Run a task corpus across a model/config matrix and compare completion, escaped defects, convergence, and cost.
---

# Evaluation harness

The harness runs a set of tasks through the loop under a matrix of engine and model configurations. Each run gets its own throwaway git repository, and each task-and-config pair gets a result. It answers questions a single run can't: which model converges faster on this kind of task, which config lets defects slip past its own gate and review, and what each costs.

## Usage

```sh
aloop-eval ./eval/spec.mjs
aloop-eval ./eval/spec.mjs --json
```

The spec is a module that exports a task `corpus` array and a config `matrix` array. Use either a default export (`export default { corpus, matrix }`) or named exports (`export const corpus = [...]; export const matrix = [...];`).

By default the command prints a table with one row per cell, then a summary table with one row per config. With `--json`, stdout holds only the JSON document with `results` and `summaries`. Run progress goes to stderr. `aloop-eval --help` lists the options, and `aloop-eval --version` prints the package version.

## Installing project agent guidance

Run `aloop-eval agents install` in the project that should receive guidance. For another project, change to its directory first. Use `aloop-eval agents install --agent codex --yes` for unattended setup with a selected agent.

Setup copies the bundled `aloop-eval-usage` skill into the project's skill directories and adds or refreshes the evaluator's managed block in `AGENTS.md`. You can install both aloop skills in the same project. Run `aloop-eval agents install --help` for options and see [setup prerequisites and installer details](loop.md#installing-project-agent-guidance).

## Spec file

```js
export const corpus = [
  {
    id: 'greet-hello',
    files: {
      'greet.js': 'module.exports = () => "TODO";\n',
      'gate-check.js': 'if (require("./greet.js")().length === 0) process.exit(1);\n',
      'hidden-check.js': 'if (require("./greet.js")() !== "hello") process.exit(1);\n',
    },
    task: 'Make greet.js return "hello".',
    gate: ['node gate-check.js'],
    heldOutCheck: ['node hidden-check.js'],
  },
];

export const matrix = [
  { name: 'claude-high', engine: { name: 'claude', effort: 'high' } },
  { name: 'codex-high', engine: { name: 'codex', effort: 'high' } },
];
```

### Task fields

Each task is one self-contained fixture:

- `id`: the task's name in results and tables.
- `files`: the starting repo contents, written relative to the fixture root before the first commit.
- `task`: the task text, written to the run's task file.
- `gate`: the visible gate commands the loop enforces during the run. Same shape as `gate` in `loop.config.mjs`.
- `heldOutCheck`: hidden checks run against the approved worktree _after_ the run finishes. Each entry takes the same forms as a `gate` command: a string, `{ argv: [...] }`, or a per-platform object. `argv` entries run without a shell, and string entries run through the host's shell. Use `argv` or per-platform entries when one corpus has to run on both POSIX and native Windows. They never appear in the gate or in any prompt, so they measure defects that got past both the gate and the review, not just gate coverage.
- `phases`: optional phase list. Defaults to `['implement', 'gate', 'review']`.

### Config fields

Each config is one point in the matrix:

- `name`: the config's name in results and tables.
- `engine`, `phases`, `configExtra`: used to build a minimal generated `loop.config.mjs`. `configExtra` is shallow-merged last, so it can add or override keys such as `publish` or `adapters`.
- `configSource`: full control over the generated config. Either a `(task) => string` function or a literal config-file string. Use it for configs the minimal file can't express, such as a fake adapter in tests.
- `runArgs`: extra arguments merged into the `runLoop` call, for example `maxRounds`.

## What each cell reports

`runEvalCell` runs one task under one config in a fresh temporary git repository. It runs `git init`, commits `files`, writes the generated config into the repository, writes the task file to a separate temporary directory outside it, then calls `runLoop` with `--yes`. It returns:

- `completed`: whether the run finished without stalling.
- `escapedDefect`: `null` if the task has no `heldOutCheck` or the run didn't complete. Otherwise `true` if the held-out check fails against the approved worktree even though the run completed, and `false` if it passes.
- `roundsToConverge`, `cost`, `durationMs`: read from the run's `manifest.json` by the same [`computeRunMetrics`](metrics.md) that `aloop metrics` uses, so the numbers match what a real run reports.
- `approvedSha`, `runDir`, `snapshotPath`: the run branch's HEAD and the run's saved artifacts.
- `error`: the error message, if the run itself threw.

A repo's `.loop/` run-state directory and the generated config would show up as untracked changes and trip the clean-tree check in implement and review. The harness appends both to the fixture's `.git/info/exclude`, so they stay out of commits and out of the task's own `.gitignore`. A task that supplies its own `loop.config.mjs` in `files` keeps that file, and the generated config is written under a unique hidden name instead.

The generated config sets `worktrees: false`, so the fixture repository is also the run's checkout. The run creates the run branch `feat/<task id>` from `master` (the default `baseBranch` and `branchPrefix`), switches to it, and leaves it checked out. `approvedSha` is that branch's HEAD, and `heldOutCheck` runs in the fixture repository. A `configSource` that sets `worktrees: true` runs the cell in a separate worktree instead.

`runEval({ corpus, matrix })` runs every task against every config and returns the flat list of cells. `summarizeEval(results)` aggregates per config:

- `completionRate`
- `escapedDefectRate`, over cells that had a `heldOutCheck`
- `avgRoundsToConverge`
- `totalCost`, which is `null` unless every cell in the config reported a cost
- `totalDurationMs`

## Library API

`runEval`, `runEvalCell`, `summarizeEval`, `formatEvalTable`, and `formatEvalSummaryTable` are also exported from the package root:

```js
import { runEval, summarizeEval } from '@syntax-syllogism/aloop';
```
