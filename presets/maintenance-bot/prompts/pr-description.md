The work on branch `{{BRANCH}}` in `{{REPO}}` is finished and reviewed. Write
the pull request description. Do not change the worktree, commit, push, or
touch the pull request; the driver does those things.

Keep tool use small and read-only. You need roughly these:

- `git log --oneline` for the branch's commits,
- `git diff --stat` against the base,
- the task file's Summary, Changelog and Code Review sections, and any
  coverage, mutation, timing or suspected-bugs files the task names.

If a command is refused, read the file directly instead. Don't retry the
command. If the worktree is not clean, stop and report the paths. Don't fix it.

Write `{{RUN_DIR}}/pr.md`. The first line is `Title: <one-line title>`, then a
blank line, then a body of no more than 250 words:

1. **What changed and why**: one or two sentences, naming the target.
2. **Result**: the measured numbers the task asks for. For example coverage
   before → after and the share of the gap filled, the mutation kill rate and
   any survivors, or the median before → after and a `Technique:` line. Copy
   the numbers from the recorded evidence. Don't recompute them.
3. **Review**: how many rounds, and any rebuttals that were recorded.
4. **Suspected bugs (not tested)**: only if the suspected-bugs file has
   content.
5. **Unresolved review findings**: only if the following is not `(none)`.
   List it verbatim:

{{UNRESOLVED_FINDINGS}}

Recorded evidence (the driver appends this to the published body; don't
repeat it):

{{EVIDENCE_SUMMARY}}

Leave out author or co-author notes.
