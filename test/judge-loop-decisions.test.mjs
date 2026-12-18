import './fast-process-identity.mjs';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { computeAggregateMetrics, computeRunMetrics } from '../src/metrics.mjs';
import { publishingAttestation } from '../src/policy.mjs';
import { runLoop } from '../src/pipeline.mjs';
import { RunState } from '../src/state.mjs';
import {
  git,
  judgeFixture,
  withFixturePath,
  withFixturePaths,
  captureLines,
  manifestFor,
} from './judge-loop-fixtures.mjs';

test('continue override completes the review and is publish-attestable after its gate', async () => {
  const { root, taskFile, bin } = await judgeFixture({ onRepeat: 'continue' });
  const summary = await withFixturePath(bin, () => runLoop({ args: { taskFile, cwd: root, yes: true } }));
  assert.equal(summary.stalled, null);
  const state = await RunState.open(join(root, '.loop/runs'), 'task', {}, { resume: true, lock: false });
  const sha = await git(root, 'rev-parse', 'HEAD');
  assert.equal(publishingAttestation(state, sha).overridden, true);
  assert.deepEqual(
    state.data.unresolvedFindings.map((finding) => finding.issue),
    ['authorization remains missing'],
  );
});

test('runner logs each judge decision and counts judge stalls in metrics', async () => {
  const [repeated, partial, failed] = await Promise.all([
    judgeFixture(),
    judgeFixture({ judge: 'partial' }),
    judgeFixture({ judge: 'timeout', timeoutMs: 10 }),
  ]);
  const repeatedLines = [];
  const partialLines = [];
  const failedLines = [];
  const [repeatedSummary, partialSummary, failedSummary] = await withFixturePaths(
    [repeated.bin, partial.bin, failed.bin],
    () =>
      Promise.all([
        captureLines(repeatedLines, () =>
          runLoop({ args: { taskFile: repeated.taskFile, cwd: repeated.root, yes: true } }),
        ),
        captureLines(partialLines, () =>
          runLoop({ args: { taskFile: partial.taskFile, cwd: partial.root, yes: true } }),
        ),
        captureLines(failedLines, () => runLoop({ args: { taskFile: failed.taskFile, cwd: failed.root, yes: true } })),
      ]),
  );
  assert.ok(repeatedLines.includes('  judge (round 2): repeated (1/1 blockers matched) → stall'));
  assert.ok(partialLines.includes('  judge (round 2): not repeated (1/2 blockers matched) → keep going'));
  assert.ok(failedLines.includes('  judge (round 2): failed closed (Judge function timed out after 10ms.) → stall'));

  const manifests = await Promise.all([repeatedSummary, partialSummary, failedSummary].map(manifestFor));
  assert.deepEqual(computeRunMetrics(manifests[0]).judge, {
    decisions: 1,
    repeatedBlockerStalls: 1,
    failedClosedStalls: 0,
    reviewOverrides: 0,
  });
  // A partial repeat that later hits the round cap is not a judge stall.
  assert.deepEqual(computeRunMetrics(manifests[1]).judge, {
    decisions: 1,
    repeatedBlockerStalls: 0,
    failedClosedStalls: 0,
    reviewOverrides: 0,
  });
  assert.deepEqual(computeAggregateMetrics(manifests).judge, {
    decisions: 3,
    repeatedBlockerStalls: 1,
    failedClosedStalls: 1,
    reviewOverrides: 0,
  });
});

test('runner logs a review override and metrics count it separately from stalls', async () => {
  const { root, taskFile, bin } = await judgeFixture({ onRepeat: 'continue' });
  const lines = [];
  const summary = await withFixturePath(bin, () => runLoop({ args: { taskFile, cwd: root, yes: true } }), lines);
  assert.ok(lines.includes('  judge (round 2): repeated (1/1 blockers matched) → continue'));
  assert.ok(lines.includes('  review-override (round 2): continuing with 1 unresolved finding (repeated-blockers)'));
  assert.deepEqual(computeRunMetrics(await manifestFor(summary)).judge, {
    decisions: 1,
    repeatedBlockerStalls: 0,
    failedClosedStalls: 0,
    reviewOverrides: 1,
  });
});

test('quiet mode prints judge decisions while dropping raw output', async () => {
  const { root, taskFile, bin } = await judgeFixture();
  const written = [];
  const previousWrite = process.stdout.write;
  process.stdout.write = (chunk, ...rest) => {
    written.push(String(chunk));
    return typeof rest.at(-1) === 'function' ? (rest.at(-1)() ?? true) : true;
  };
  try {
    await withFixturePath(bin, () => runLoop({ args: { taskFile, cwd: root, yes: true, quiet: true } }));
  } finally {
    process.stdout.write = previousWrite;
  }
  assert.ok(written.includes('  judge (round 2): repeated (1/1 blockers matched) → stall\n'));
});
