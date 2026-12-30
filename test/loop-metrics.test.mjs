import './fast-process-identity.mjs';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, loadRunsDir } from '../src/config.mjs';
import { computeAggregateMetrics, computeRunMetrics } from '../src/metrics.mjs';
import { getAggregateMetrics, getRunStatus, listRunStatuses, resolveRunsDir } from '../src/operations.mjs';
import { repoFixture } from './loop-fixtures.mjs';

test('run metrics aggregate phase usage and reviewer convergence', () => {
  const metrics = computeRunMetrics({
    phases: [
      { phase: 'implement', role: 'agent', status: 'completed', durationMs: 100, tokens: 10, cost: 0.1 },
      {
        phase: 'review',
        role: 'verdict',
        round: 1,
        status: 'completed',
        durationMs: 20,
        tokens: 5,
        cost: 0.05,
        verdict: { verdict: 'CHANGES_REQUESTED', blocking: [{ issue: 'fix' }] },
      },
      { phase: 'address', role: 'repair', round: 1, status: 'completed', durationMs: 30, tokens: 7, cost: 0.07 },
      {
        phase: 'review',
        role: 'verdict',
        round: 2,
        status: 'completed',
        durationMs: 25,
        tokens: 6,
        cost: 0.06,
        verdict: { verdict: 'APPROVED', blocking: [] },
      },
    ],
  });

  assert.deepEqual(metrics.total, {
    durationMs: 175,
    tokens: 28,
    cost: 0.28,
    reportedTokens: 28,
    reportedCost: 0.28,
    usageCoverage: {
      applicableEntries: 4,
      tokensReported: 4,
      costReported: 4,
      tokenCoverage: 1,
      costCoverage: 1,
    },
  });
  assert.equal(metrics.phases.review.durationMs, 45);
  assert.equal(metrics.convergence.roundsToConverge, 2);
  assert.deepEqual(metrics.convergence.roundsToApprovalDistribution, { 2: 1 });
  assert.equal(metrics.reviewer.catchRate, 0.5);
  assert.equal(metrics.reviewer.findingsCleared, 1);
  assert.equal(metrics.reviewer.findingsClearedPerRound, 1);
});

test('review group metrics count only aggregate verdicts and real agent usage', () => {
  const verdict = (phase, round, result, blocking = []) => ({
    phase,
    round,
    reviewGroup: 'review',
    status: 'completed',
    durationMs: 10,
    tokens: 2,
    cost: 0.02,
    verdict: { verdict: result, blocking },
  });
  const blocked = [{ issue: 'fix security finding' }];
  const entries = [
    verdict('review', 1, 'APPROVED'),
    verdict('review-security', 1, 'CHANGES_REQUESTED', blocked),
    { ...verdict('review', 1, 'CHANGES_REQUESTED', blocked), aggregate: true, tokens: undefined, cost: undefined },
    verdict('review', 2, 'APPROVED'),
    verdict('review-security', 2, 'APPROVED'),
    { ...verdict('review', 2, 'APPROVED'), aggregate: true, tokens: undefined, cost: undefined },
  ];
  const metrics = computeRunMetrics({ phases: entries });
  assert.equal(metrics.reviewer.rounds, 2);
  assert.equal(metrics.reviewer.approvals, 1);
  assert.equal(metrics.reviewer.changesRequested, 1);
  assert.equal(metrics.reviewer.findingsCleared, 1);
  assert.equal(metrics.convergence.roundsToConverge, 2);
  assert.equal(metrics.convergence.roundsObserved, 2);
  assert.equal(metrics.phases.review.entries, 2);
  assert.equal(metrics.total.tokens, 8);
  assert.equal(metrics.total.cost, 0.08);
});

test('metrics preserve unknown usage while reporting duration', () => {
  const metrics = computeRunMetrics({
    phases: [{ phase: 'gate', role: 'gate', status: 'completed', durationMs: 42, gateReceipts: [] }],
  });
  assert.deepEqual(metrics.total, {
    durationMs: 42,
    tokens: null,
    cost: null,
    reportedTokens: null,
    reportedCost: null,
    usageCoverage: {
      applicableEntries: 0,
      tokensReported: 0,
      costReported: 0,
      tokenCoverage: null,
      costCoverage: null,
    },
  });
  assert.equal(metrics.phases.gate.durationMs, 42);
  assert.equal(metrics.phases.gate.tokens, null);
  assert.equal(metrics.phases.gate.cost, null);
});

test('run metrics sum agent usage without gate entries erasing totals', () => {
  const metrics = computeRunMetrics({
    phases: [
      { phase: 'implement', kind: 'agent', role: 'agent', status: 'completed', durationMs: 80, tokens: 10, cost: 0.1 },
      { phase: 'gate', kind: 'gate', role: 'gate', status: 'completed', durationMs: 40, gateReceipts: [] },
    ],
  });

  assert.equal(metrics.total.durationMs, 120);
  assert.equal(metrics.total.tokens, 10);
  assert.equal(metrics.total.cost, 0.1);
  assert.deepEqual(metrics.total.usageCoverage, {
    applicableEntries: 1,
    tokensReported: 1,
    costReported: 1,
    tokenCoverage: 1,
    costCoverage: 1,
  });
});

test('run metrics sum review usage without judge entries erasing totals', () => {
  const judge = (details) => ({
    phase: 'review',
    role: 'judge',
    round: 2,
    status: 'completed',
    durationMs: 5,
    ...details,
  });
  const metrics = computeRunMetrics({
    phases: [
      { phase: 'review', role: 'verdict', round: 2, status: 'completed', durationMs: 50, tokens: 100, cost: 1 },
      judge({ decision: { skipped: 'no previous blocking findings' } }),
      judge({ status: 'stalled', failure: { reason: 'timeout' } }),
      judge({ status: 'skipped' }),
      judge({ judge: 'byo', decision: { repeated: false, matches: [] }, action: 'keep going' }),
      { phase: 'review', role: 'review-override', round: 2, status: 'completed', reason: 'repeated-blockers' },
    ],
  });

  assert.equal(metrics.total.tokens, 100);
  assert.equal(metrics.total.cost, 1);
  assert.equal(metrics.total.usageCoverage.applicableEntries, 1);
  assert.equal(metrics.phases.review.tokens, 100);
  assert.equal(metrics.phases.review.cost, 1);
  assert.equal(metrics.phases.review.attempts, 1);
  assert.equal(metrics.phases.review.entries, 1);
  assert.equal(metrics.phases.review.completed, 1);
  assert.equal(metrics.phases.review.stalled, 0);
  assert.equal(metrics.phases.review.skipped, 0);
  assert.equal(metrics.phases.review.stallRate, 0);
  assert.equal(metrics.phases.review.durationMs, 50);
  assert.equal(metrics.total.durationMs, 50);
  assert.equal(metrics.judge.decisions, 4);
  assert.equal(metrics.judge.failedClosedStalls, 1);
  assert.equal(metrics.judge.reviewOverrides, 1);
  const aggregate = computeAggregateMetrics([
    {
      phases: [
        { phase: 'review', status: 'completed', durationMs: 50, tokens: 100, cost: 1 },
        judge({ status: 'stalled', failure: { reason: 'timeout' } }),
      ],
    },
  ]);
  assert.equal(aggregate.phases.review.attempts, 1);
  assert.equal(aggregate.phases.review.stalled, 0);
  assert.equal(aggregate.total.durationMs, aggregate.phases.review.durationMs);
});

test('aggregate metrics combine runs and calculate distributions', () => {
  const first = {
    phases: [
      {
        phase: 'review',
        role: 'verdict',
        round: 1,
        status: 'completed',
        durationMs: 10,
        tokens: 2,
        cost: 0.02,
        verdict: { verdict: 'APPROVED', blocking: [] },
      },
    ],
  };
  const second = {
    phases: [
      {
        phase: 'review',
        role: 'verdict',
        round: 1,
        status: 'completed',
        durationMs: 20,
        verdict: { verdict: 'CHANGES_REQUESTED', blocking: [{ issue: 'fix' }] },
      },
    ],
  };
  const metrics = computeAggregateMetrics([first, second]);
  assert.equal(metrics.runs, 2);
  assert.equal(metrics.total.durationMs, 30);
  assert.equal(metrics.total.tokens, null);
  assert.deepEqual(metrics.total.usageCoverage, {
    applicableEntries: 2,
    tokensReported: 1,
    costReported: 1,
    tokenCoverage: 0.5,
    costCoverage: 0.5,
  });
  assert.deepEqual(metrics.convergence.roundsToApprovalDistribution, { 1: 1 });
  assert.equal(metrics.reviewer.rounds, 2);
  assert.equal(metrics.reviewer.catchRate, 0.5);
});

test('read operations surface per-run and aggregate metrics from saved manifests', async () => {
  const runs = await mkdtemp(join(tmpdir(), 'loop-runs-'));
  const runDir = join(runs, 'demo');
  await mkdir(runDir, { recursive: true });
  await writeFile(
    join(runDir, 'state.json'),
    JSON.stringify({
      runId: 'run-1',
      status: 'completed',
      completed: ['review'],
      branch: 'feat/demo',
      startedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:01:00.000Z',
    }),
  );
  await writeFile(
    join(runDir, 'manifest.json'),
    JSON.stringify({
      phases: [
        {
          phase: 'review',
          role: 'verdict',
          round: 1,
          status: 'completed',
          durationMs: 60,
          verdict: { verdict: 'APPROVED', blocking: [] },
        },
      ],
    }),
  );

  const status = await getRunStatus(runs, 'demo');
  assert.equal(status.status, 'completed');
  assert.equal(status.metrics.total.durationMs, 60);
  assert.equal((await listRunStatuses(runs, { includeMetrics: true }))[0].metrics.reviewer.approvals, 1);
  assert.equal((await getAggregateMetrics(runs)).convergence.converged, 1);
});

test('loadRunsDir resolves the runs directory without validating the pipeline', async () => {
  const { root } = await repoFixture({
    // A gate phase with no gate commands makes loadConfig reject; loadRunsDir
    // must still resolve the configured runs directory.
    config: 'export default { gate: [], runsDir: "custom/runs" };\n',
  });
  await assert.rejects(loadConfig(root), /gate phase but no gate commands/);
  assert.equal(await loadRunsDir(root), 'custom/runs');
});

test('read-only commands inspect saved runs when the pipeline config is invalid', async () => {
  const { root } = await repoFixture({
    // No gate commands: the current pipeline is unrunnable, but saved runs must
    // remain inspectable for postmortem after a config change.
    config: 'export default { gate: [] };\n',
  });
  await assert.rejects(loadConfig(root), /gate phase but no gate commands/);

  const runDir = join(root, '.loop', 'runs', 'demo');
  await mkdir(runDir, { recursive: true });
  await writeFile(
    join(runDir, 'state.json'),
    JSON.stringify({
      runId: 'run-1',
      status: 'completed',
      completed: ['review'],
      branch: 'feat/demo',
    }),
  );
  await writeFile(
    join(runDir, 'manifest.json'),
    JSON.stringify({
      phases: [
        {
          phase: 'review',
          role: 'verdict',
          round: 1,
          status: 'completed',
          durationMs: 60,
          verdict: { verdict: 'APPROVED', blocking: [] },
        },
      ],
    }),
  );

  const { runsDir } = await resolveRunsDir(root);
  const metrics = await getAggregateMetrics(runsDir);
  const status = await getRunStatus(runsDir, 'demo');

  assert.equal(metrics.runs, 1);
  assert.equal(metrics.total.durationMs, 60);
  assert.equal(status.status, 'completed');
  assert.equal(status.metrics.total.durationMs, 60);
});
