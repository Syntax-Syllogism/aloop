---
name: aloop-usage
description: Plan, preview, monitor, and resume aloop coding runs. Use when turning a task file or inline request into a configured run or diagnosing a stopped phase.
---

# Run a coding task with aloop

1. Use `aloop doctor` from the project directory to check Git, the project configuration, and configured tools. Use `aloop init` to scaffold `loop.config.mjs` and prompts for a new project.
2. Read `aloop help run` for current options. Pass work through `--task-file` or `--task`. Use `--config <path>` for a different configuration and `--preset work-item` for a task using that preset, or `--preset maintenance-bot` for an unattended maintenance run that ends in a draft PR.
3. Preview the phases and rendered prompts before starting:

   ```sh
   aloop run --task-file plans/retry-uploads.md --name retry-uploads --dry-run
   aloop run --task-file plans/retry-uploads.md --name retry-uploads
   ```

   Add `--yes` for authorized unattended execution. A run can create a branch and worktree, invoke configured agents and gates, and consume model usage.

4. Use `aloop status retry-uploads` for the latest phase and verdict, `aloop inspect retry-uploads` for saved phase evidence, and `aloop watch retry-uploads --format compact` for live changes. Consult `aloop help watch` for monitoring options. `aloop usage` shows calls, tokens, cost, usage-limit hits, and any remaining quota per engine. It reports only and never changes engine selection.
5. On a failure or stall, read the reported phase error and logs, fix the cause, then use `aloop run --resume --name retry-uploads`. To rerun a particular phase, add `--from <phase>`. Use `--note-file <path>` to supply an instruction to the resumed phase.
6. The built-in engines are `claude`, `codex`, `agy`, `gemini`, and `opencode`. To survive usage limits or model outages, give a phase a list in `engines`, such as `implement: ['opencode', 'codex']`. A limit or outage on one engine moves the phase to the next. If every engine is exhausted, the run stalls with the engine's reset time; resume after it.
7. `aloop reconcile` reports how past runs ended from their pull requests (merged, closed, or abandoned) and which review findings a merged run still carried. It only previews; `--yes` records the outcomes.

Review the configured phases and remote before authorizing a run that includes `publish`. The configured backend can push the branch and create or update a PR or MR. Merging and releasing are separate operations.
