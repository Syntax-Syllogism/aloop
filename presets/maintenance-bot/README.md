# Maintenance-bot preset

Prompts for unattended maintenance runs, where no human watches the loop and
the result is a draft pull request. Typical tasks are closing coverage gaps,
speeding up or de-flaking tests, and removing dead code. The prompts suit
hosted or free models that may be less capable than a frontier model, without
fencing them in so tightly that they cannot do the work.

## What the prompts do

- **Read freely, change narrowly.** The agent may read, search and run
  anything in the repository. Changes stay inside the paths and kinds of file
  the task allows.
- **Observe before asserting.** Before writing an expectation, the agent runs
  the code and records what it actually does. When the observed behaviour looks
  like a product bug, the agent records it as a suspected bug and does not
  encode it in a test.
- **Gate repair within the task's rules.** `fix-gate` first sorts each
  failure into one of three kinds: the change is wrong, the change broke
  something nearby, or the environment or gate check is at fault. It fixes the
  first two and reports the third instead of working around it. A failure that
  survives two honest attempts is treated as the third kind.
- **Typed `BLOCKED:` lines.** When the agent cannot proceed, it writes
  `BLOCKED: <rules|environment|gate-check|task>: <reason>` under the task
  file's `## Changelog`. A scheduler can then sort runs without reading the
  logs.
- **Evidence-based review.** The reviewer blocks only on a broken acceptance
  criterion, a CI or test failure it can name, or a demonstrated correctness
  bug, and only when the task's rules allow the fix. Everything else is a nit,
  so rounds are not spent on style.
- **Cheap PR descriptions.** The description phase summarises from the diff
  and the run's artefacts with few tool calls.
- **Notes go in the task file.** `BLOCKED:` lines go under `## Changelog` and
  review notes under `## Code Review`, so the task file needs those sections.
  The prompts leave the rest of the task file alone.

Put task-specific limits in the task itself, under **Review Blockers** and
**Acceptance Criteria**: which paths may change, and which constructs the gate
rejects (for example skipped or focused tests).

## Use

```sh
aloop --preset maintenance-bot --task-file ./tasks/coverage-gap.md
```

Set `preset: 'maintenance-bot'` in `loop.config.mjs` to use it on every run.
Project prompt files in `.loop/prompts/` still win, file by file, and the
packaged defaults fill the prompts the preset does not provide (`docs`,
`evidence`, and the routed reviewers).

The preset includes a sample `loop.config.mjs` with an engine fallback list
and a short review loop. For an editable copy of it and the prompts, run:

```sh
aloop init --preset maintenance-bot
```
