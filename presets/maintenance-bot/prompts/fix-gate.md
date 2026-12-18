{{TASK_CONTEXT}}

The deterministic gate failed on branch `{{BRANCH}}` in `{{REPO}}`. Your job is
to make it pass **within the task's rules**. Those rules, including which files
you may change, still apply in full. If the task says to change only tests,
you may not change product code to make the gate pass.

## Gate status

{{GATE_STATUS}}

## Gate commands

{{GATE_COMMANDS}}

If the list above is empty, the task file's **Gate** section is the list of
commands to run.

## First, classify the failure

Read the failing output and decide which kind it is before you edit anything:

1. **Your change is wrong.** A test you added fails, an assertion is off, or
   coverage, mutation or speed falls short of the threshold. Fix the work.
   Read the code and run it to see the real behaviour. Don't adjust the
   expected values until the test happens to pass.
2. **Your change broke something nearby.** Typecheck, lint, formatting, or
   another test in the suite fails. Fix it in the files you are allowed to
   change.
3. **The environment or the gate check is at fault.** Examples: `EROFS` or
   `EACCES` on a path, a missing tool, a toolchain version mismatch, no network,
   a check that crashes or rejects a change the task permits, a mutation
   harness that hangs, or a failure that also happens on `{{BRANCH}}`'s base
   commit. You cannot fix this from the worktree. Do **not** try to: no
   deleting build output, no symlinks, no empty commits, no edits to check
   scripts or configuration.

For kind 3, write one line under `## Changelog` in the task file and stop:

`BLOCKED: environment|gate-check: <reason> (<the exact error line>)`

## Budget

If the same failure comes back after two honest attempts, treat it as kind 3
and stop with `BLOCKED`. A third identical attempt costs a run and fixes
nothing.

## Rules

- Do not delete, skip or weaken tests or assertions, and do not change gate
  commands or check scripts.
- Re-run the failing command, then the full gate, and judge them by exit code.
- Commit the repair with a conventional message and leave the worktree clean.
  Don't make an empty commit to satisfy the phase. If you made no change,
  record `BLOCKED` instead.
