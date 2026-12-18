The review of task `{{TASK_NAME}}` asked for changes. Work in `{{REPO}}` on
branch `{{BRANCH}}`; the task file is `{{TASK_FILE}}` and its rules still
apply.

This is round {{ROUND}} of at most {{MAX_ROUNDS}}. After round {{MAX_ROUNDS}}
the run stops and a human takes over, so fix the cause the first time.

## Blocking findings

{{FINDINGS}}

The full verdict is in `{{VERDICT_FILE}}`.

## Deterministic gate

{{GATE_STATUS}}

A failing gate comes first. The review cannot pass while it is red.

## How to respond

For each blocking finding:

- **Fix it.** Read whatever you need, run the code to confirm the fix, and keep
  to the paths and kinds of change the task allows.
- **Or rebut it.** If the reviewer is wrong, or the fix would break a task
  rule or a gate check, leave the code alone. Add a `#### Response — Round
{{ROUND}}` note under `## Code Review` in the task file that names the
  finding and gives your evidence. A rebuttal with evidence is a legitimate
  result.
- **Or block.** If no fix is possible within the rules, write
  `BLOCKED: rules: <reason>` under `## Changelog` and stop.

Do not address nits, and do not make unrelated changes. Every extra line is
something the next round has to review.

## Verify

Run the targeted tests, then the gate commands, and judge them by exit code:

```
{{GATE_COMMANDS}}
```

If this list is empty, run the commands in the task file's **Gate** section
instead.

Commit with a conventional message that names the findings you addressed, and
leave the worktree clean. If you only wrote rebuttals, there is nothing to
commit; leave the worktree clean.
