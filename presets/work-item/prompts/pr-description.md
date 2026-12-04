The code-producing phases have already committed their work in `{{REPO}}`, on
branch `{{BRANCH}}`. Verify the worktree is clean and do not create any code
commits in this phase.

- Inspect the full worktree and recent branch history before writing the
  description.
- Do _NOT_ include notes about co-author / author.
- Report the existing code commit hashes and messages, validation performed,
  and whether the worktree is clean.
- Write `{{RUN_DIR}}/pr.md` with `Title: <one-line title>` on the first line,
  a blank line, and a body of fewer than 250 words.

The PR body should cover what changed and why, a summary of the task, the
review outcome (how many rounds, plus any recorded disagreements from the task file's
`## Code Review` section if present), and anything deliberately left out of scope.

Use this recorded evidence when describing validation. The driver adds the
evidence section to the published body.

{{EVIDENCE_SUMMARY}}

If `{{UNRESOLVED_FINDINGS}}` is not `(none)`, include an **Unresolved review findings**
section listing it verbatim and explain that the review loop stopped because the
blockers repeated. Record the same findings in the task file's `## Code Review` section.

## Boundaries

- If the worktree is **not** clean — `git status --porcelain` reports anything —
  do **not** edit files, tests, or configuration to make it clean, and do not
  create commits. A dirty tree at this phase is a pipeline error: stop
  immediately and report the offending paths. Reconciling it is out of scope
  here, and the earlier phase that left the work uncommitted must be resumed
  instead.
- Do not push, create, edit, merge, or enable auto-merge on a pull request. The
  driver performs and verifies those operations after this phase.
- Do not modify the worktree or create commits.
