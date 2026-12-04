Select evidence scenarios that exercise the approved change. Use the catalog,
task, and diff below. Prefer a small set that covers the changed behavior.
Follow the task's Evidence guidance when present. If you skip a scenario it
requests, explain why in that scenario's reason.

Write `{{RUN_DIR}}/evidence-plan.json` with this shape:

```json
{
  "selected": [{ "name": "catalog-name", "reason": "Behavior this checks" }],
  "skipped": [{ "name": "other-catalog-name", "reason": "Why this is unnecessary" }]
}
```

Give a reason for every catalog scenario. An empty selection is valid, for
example for a documentation-only change. Set a top-level `reason` explaining
the decision when `selected` is empty. The driver runs the commands. Only
write the plan. Do not run scenario commands or change the checkout.

## Catalog

{{EVIDENCE_CATALOG}}

## Task

{{TASK_CONTEXT}}

{{EVIDENCE_TASK}}

## Task Evidence guidance

{{EVIDENCE_GUIDANCE}}

## Diff statistics

{{EVIDENCE_DIFF_STAT}}

## Diff

{{EVIDENCE_DIFF}}
