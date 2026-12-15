---
name: aloop-eval-usage
description: Define an aloop evaluation corpus and config matrix, run it, and interpret completion, escaped defects, convergence, and cost.
---

# Compare aloop configurations

Use `aloop-eval --help` for current options. Supply a trusted JavaScript module with named exports `corpus` and `matrix`, or a default export containing both arrays. Each task/config pair runs in its own temporary Git repository. The module and its checks run as code, and configured engines can consume model usage.

```js
export const corpus = [
  {
    id: 'greet-hello',
    files: { 'greet.cjs': 'module.exports = () => "TODO";\n' },
    task: 'Make greet.cjs return "hello".',
    gate: [{ argv: ['node', '-e', 'if (!require("./greet.cjs")()) process.exit(1)'] }],
    heldOutCheck: [{ argv: ['node', '-e', 'if (require("./greet.cjs")() !== "hello") process.exit(1)'] }],
  },
];
export const matrix = [
  { name: 'codex-default', engine: { name: 'codex' } },
  { name: 'claude-default', engine: { name: 'claude' } },
];
```

Use only engines available for the evaluation. A task may specify `phases`. A matrix entry can supply `phases`, `configExtra`, a complete `configSource`, or `runArgs` such as `maxRounds`. Keep checks used to detect escaped defects in `heldOutCheck` and out of the visible gate and task text.

```sh
aloop-eval ./eval/greeting.mjs
aloop-eval ./eval/greeting.mjs --json
```

The table gives one row per cell and summaries by config. With `--json`, read `results` and `summaries` from stdout and watch progress on stderr. A completed cell finished the configured phases without stalling. An escaped defect means a held-out check failed after completion. The defect result is unknown when the cell failed to complete or no held-out check was supplied.

For incomplete cells, inspect `error` and any saved artifacts at `runDir` or `snapshotPath`. Check engine availability, fixture dependencies, and review or gate failures before retrying. Compare completion and escaped defects alongside rounds, duration, and reported cost.
