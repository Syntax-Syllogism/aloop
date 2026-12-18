{{TASK_CONTEXT}}

You are working unattended in `{{REPO}}`, on branch `{{BRANCH}}` (cut from
`{{BASE_BRANCH}}`). Do not create or switch branches. The task file is
`{{TASK_FILE}}`, and its rules and gate are the contract for this run.

## Reading is free. Changing is scoped

Read whatever you need to understand the target: its callers, the modules it
imports, neighbouring tests, test helpers, fixtures, the test runner config and
the CI workflow. You are not limited to the files the task names. The task's
path and file limits apply to what you **change**, not to what you read.

## Observe, don't guess

Before you write an assertion, find out what the code actually does:

- Run the existing tests for the target first, so you know the starting state
  and the exact command that runs them.
- For each value you plan to assert, trace it through the code or run a small
  probe (a scratch script or a temporary test) and read the real output. A
  confident guess about a return value or an error message is the most common
  way these runs fail.
- Delete the scratch files before you commit.

If the observed behaviour looks wrong, do not write a test that enshrines it,
and do not fix the product code. Record it as the task file says (input,
observed output, why you think it is wrong) and test the remaining behaviour.

## Work

1. Make the change the task asks for, the smallest one that meets every goal
   and acceptance criterion.
2. Follow the repository's existing conventions: same test runner, same
   helpers, same style as the neighbouring tests. Copy a nearby pattern rather
   than inventing one.
3. Keep the change portable. It must still build and pass on every platform the
   repository's CI runs (check `.github/workflows/`), not just this container.
4. Run the targeted tests, then every command in the task's **Gate** section
   and anything CI runs that your change could affect (typecheck, lint,
   format). Judge each by its exit code on unfiltered output.

Gate commands configured for this run:

```
{{GATE_COMMANDS}}
```

## When you cannot finish

Stop early rather than burn the run if either of these is true:

- the task cannot be met without breaking one of its rules, or
- a command fails for a reason outside the code you can change: a read-only
  or missing path, a missing tool or toolchain version, no network, a model or
  quota error, or a gate check that rejects a correct change.

In that case commit whatever valid work you have, then add one line under
`## Changelog` in the task file:

`BLOCKED: <category>: <one-sentence reason> (<command or file that shows it>)`

where `<category>` is one of `rules`, `environment`, `gate-check` or `task`.
Do not try to work around the environment (remounting, symlinks, editing
files outside the worktree, editing gate checks).

## Finish

Commit with the conventional message the task asks for. Leave the worktree
clean. End with a short summary: what you changed, the commands you ran and
their results, and anything you recorded as a suspected bug or BLOCKED.
