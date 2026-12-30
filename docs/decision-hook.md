---
title: Decision hook
description: Opt-in incident spool for stalled, ambiguous, and failed runs, including configuration, inbox consultation, record schemas, and resolutions.
---

# Decision hook

`decisionHook` is an opt-in adapter for forwarding stalled runs, gate dead ends, ambiguous task instructions, and terminal failures to a decision inbox. It is off by default. While disabled, aloop makes no inbox calls and writes no spool file. Dry runs also never call the hook or write the spool.

## Configuration

Enable it in `loop.config.mjs`:

```js
export default {
  decisionHook: {
    spool: '~/.local/state/aloop/incidents.jsonl', // default
    bin: 'my-decision-cli', // optional; override the default inbox command
    timeoutMs: 5000, // inbox query timeout
    repo: 'aloop', // optional repo label; defaults to the repository root directory name
  },
};
```

- `decisionHook`: `null` or `false` to disable (the default), `true` for defaults, or an object. `{ enabled: false }` also disables it. Unknown keys are rejected at config load.
- `spool`: a non-empty file path. When omitted, `ALOOP_DECISION_SPOOL` supplies the path if set, otherwise `~/.local/state/aloop/incidents.jsonl`. A leading `~` expands to the home directory, and relative paths resolve from the repository root.
- `bin`: a non-empty command name or path for the inbox CLI. Override the default when using a different inbox command.
- `timeoutMs`: a positive integer bounding each inbox query, default `5000`.
- `repo`: an optional non-empty label. When omitted, it is the repository root directory name.

`decisionHook` is per-invocation, not run identity. Like `quiet` and `heartbeatMinutes`, it is excluded from the run's configuration hash, so enabling, disabling, or changing it between a run and its `--resume` or `aloop replay` is not a configuration change. Toggling it off before a `--resume` also skips resolution records for that invocation, so previously open incidents remain open until a hook-enabled run or `aloop cancel` closes them.

## When it records an incident

A real run records one incident for each failed attempt. Reported stalls and thrown failures include:

- a failing gate or gate repair stall;
- a verdict round cap, repeated blockers, or an approval withheld while the repair gate fails;
- a budget stall, review stall, or verdict parse failure;
- a publish refusal or failure;
- a thrown engine, setup, or checkout error.

Interactive quit or a refused required-phase skip is not reported. A run that later completes, including through `--resume`, records a resolution for its open incidents. `aloop cancel` records an abandoned resolution for them.

The incident's `kind` is classified from the failure:

- a `BLOCKED: task: ...` or `BLOCKED: rules: ...` line makes it `ambiguity`;
- a `BLOCKED: environment: ...` or `BLOCKED: gate-check: ...` line makes it `failure`;
- a thrown error makes it `failure`;
- any other reported stall makes it `stall`.

`BLOCKED:` lines are read from the task text and any stalled output. The last matching line sets `blockedCategory` and decides between `ambiguity` and `failure` when one is present. The incident's `class` is `failure.aloop.<kind>`.

Before emitting an incident, the hook consults the configured inbox CLI with `rules --json` and `learnings` with `timeoutMs`. `rules --json` contributes the version, the total rule count, and up to 10 rules whose `class` matches `failure.aloop.<kind>`. Learnings contribute up to 2000 characters of Markdown with a `truncated` flag. An unavailable or malformed query is recorded as `{ "ok": false, "error": "..." }` after redaction.

Evidence is collected from stalled output, the run error, outstanding findings, the latest manifest failure and engine summary, the phase log tail, and up to five recent `BLOCKED:` lines. Engine, gate, manifest, task, and log excerpts pass through the same secret redaction as `src/failure.mjs` and are bounded in the record.

## Spool records

The spool is append-only JSONL, created with mode `0600` and fsynced after each append. Records are never rewritten, and duplicate event ids are not appended again (for example, a duplicate event from another producer). Writers serialize the deduplication check and append, and an unterminated crash-truncated tail is separated with a newline before the next event. Its schema is the downstream consumer contract.

An incident record:

```json
{
  "schemaVersion": 1,
  "type": "incident",
  "id": "<sha256 of type, key, revision, kind, runId>",
  "key": "aloop:<repo>:<run>:<phase>:<attempt>",
  "at": "2026-12-26T12:00:00.000Z",
  "producer": "aloop",
  "repo": "aloop",
  "run": "ss-demo-feature",
  "runId": "m1x2y3-abcd1234",
  "runDir": "/repo/.loop/runs/ss-demo-feature",
  "branch": "feat/ss-demo-feature",
  "phase": "gate",
  "attempt": 1,
  "revision": "<git sha at the failure>",
  "kind": "stall | ambiguity | failure",
  "class": "failure.aloop.<kind>",
  "reason": "<redacted, at most 500 characters>",
  "blockedCategory": "task",
  "evidence": [
    {
      "kind": "log | output | engine | failure | error | findings | blocked | reason",
      "label": "...",
      "path": "...",
      "text": "<redacted, at most 2000 characters>"
    }
  ],
  "consulted": {
    "rules": {
      "ok": true,
      "version": 3,
      "count": 1,
      "matching": [{ "id": "r1", "class": "failure.aloop.stall", "choice": "a", "mode": "shadow", "expires": "..." }]
    },
    "learnings": { "ok": true, "markdown": "<redacted, at most 2000 characters>", "truncated": false }
  },
  "choices": [
    {
      "id": "a",
      "label": "Resume this attempt",
      "detail": "...",
      "recommended": true,
      "action": {
        "type": "resume-run",
        "repo": "aloop",
        "run": "ss-demo-feature",
        "phase": "gate",
        "attempt": 1,
        "revision": "<sha>"
      }
    },
    {
      "id": "b",
      "label": "Abandon this attempt",
      "detail": "...",
      "recommended": false,
      "action": {
        "type": "abandon-run",
        "repo": "aloop",
        "run": "ss-demo-feature",
        "phase": "gate",
        "attempt": 1,
        "revision": "<sha>"
      }
    }
  ]
}
```

The `key` is stable across process restarts for the same repo, run, phase, and attempt. Overlong keys are shortened and given a hash suffix. `attempt` is a stable counter derived as the number of manifest entries recorded for the phase so far, with a minimum of 1; routing and repair entries count too, so it is not a retry number. `revision` is the worktree `HEAD` SHA when available, falling back to a recorded manifest SHA for the phase or run and then `unknown`. `blockedCategory` is present when a `BLOCKED:` line was found. Incident and resolution ids also include the run's `runId`, so a fresh run that reuses a run slug after an earlier resolved run records distinct events.

Choices carry `resume-run` and `abandon-run` actions bound to that exact attempt and revision, so an executor can check the current run state, locks, and attempt limits before acting.

A resolution record closes every still-open incident key for the same `repo` and `run` without deleting earlier incidents:

```json
{
  "schemaVersion": 1,
  "type": "resolution",
  "id": "<sha256 of type, key, outcome, runId>",
  "key": "aloop:<repo>:<run>:<phase>:<attempt>",
  "at": "2026-12-26T12:05:00.000Z",
  "producer": "aloop",
  "repo": "aloop",
  "run": "ss-demo-feature",
  "runId": "m1x2y3-abcd1234",
  "phase": "gate",
  "attempt": 1,
  "revision": "<incident revision>",
  "outcome": "resolved | abandoned",
  "reason": "run completed | run cancelled by operator"
}
```

[`aloop reconcile --yes`](operations.md#reconciling-run-outcomes) records `resolved` for a merged run and `abandoned` for a closed or abandoned one, with a reason starting `reconciled:`. A completed run records `resolved` with `run completed`; `aloop cancel` records `abandoned` with `run cancelled by operator`.

## Failure handling

Hook failures never change the run result or the run's CLI exit status. An unavailable inbox is recorded in `consulted`, and an unwritable spool or other hook error is returned to the caller. Run and resume exits log it as a `decision hook: <message>` warning. `aloop cancel` logs the same warning when its resolution cannot be written and still completes. [`aloop reconcile --yes`](operations.md#reconciling-run-outcomes) is the exception: it reports the error on that run, records no outcome for it, and exits with 1, so a later run retries.

## Consumer contract

Downstream consumers read this spool as JSONL events and join events by `repo`, `run`, `phase`, and `attempt`. The spool is event input only: never replace a producer's complete open card set with one incident event. Reconcile all open incidents from the spool into a complete snapshot before syncing a producer.
