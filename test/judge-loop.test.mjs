import './fast-process-identity.mjs';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { computeRunMetrics } from '../src/metrics.mjs';
import { runLoop } from '../src/pipeline.mjs';
import { RunState } from '../src/state.mjs';
import { git, judgeFixture, withFixturePath, manifestFor } from './judge-loop-fixtures.mjs';

test('runner stalls repeated blockers before the final-round cap and records matched pairs', async () => {
  const { root, taskFile, bin } = await judgeFixture();
  const summary = await withFixturePath(bin, () => runLoop({ args: { taskFile, cwd: root, yes: true } }));
  assert.equal(summary.stalled.reason, 'repeated blockers');
  assert.match(summary.stalled.output, /authorization remains missing.*missing authorization/s);
  const manifest = JSON.parse(await readFile(join(summary.runDir, 'manifest.json'), 'utf8'));
  const entry = manifest.phases.find((phase) => phase.role === 'judge');
  assert.equal(entry.decision.repeated, true);
  assert.match(entry.matchSummary, /authorization/);
});

test('runner records partial repeats and continues to the ordinary round cap', async () => {
  const { root, taskFile, bin } = await judgeFixture({ judge: 'partial' });
  const summary = await withFixturePath(bin, () => runLoop({ args: { taskFile, cwd: root, yes: true } }));
  assert.equal(summary.stalled.reason, 'round cap reached');
  const manifest = JSON.parse(await readFile(join(summary.runDir, 'manifest.json'), 'utf8'));
  const entry = manifest.phases.find((phase) => phase.role === 'judge');
  assert.equal(entry.decision.repeated, false);
  assert.deepEqual(entry.decision.unmatched, [1]);
});

test('runner records and logs a skipped judgement when a round has too many blockers', async () => {
  const laterBlockers = Array.from({ length: 41 }, (_, line) => ({
    file: 'src/a.mjs',
    line: line + 1,
    issue: 'missing check',
  }));
  const { root, taskFile, bin } = await judgeFixture({ laterBlockers });
  const lines = [];
  const summary = await withFixturePath(bin, () => runLoop({ args: { taskFile, cwd: root, yes: true } }), lines);
  assert.equal(summary.stalled.reason, 'round cap reached');
  assert.ok(lines.includes('  judge (round 2): skipped (too many blockers)'));
  const manifest = await manifestFor(summary);
  const entry = manifest.phases.find((phase) => phase.role === 'judge');
  assert.deepEqual(entry.decision, { skipped: 'too many blockers' });
  assert.equal(entry.round, 2);
  assert.deepEqual(computeRunMetrics(manifest).judge, {
    decisions: 1,
    repeatedBlockerStalls: 0,
    failedClosedStalls: 0,
    reviewOverrides: 0,
  });
});

test('runner fails closed when a function judge times out', async () => {
  const { root, taskFile, bin } = await judgeFixture({ judge: 'timeout', timeoutMs: 10 });
  const summary = await withFixturePath(bin, () => runLoop({ args: { taskFile, cwd: root, yes: true } }));
  assert.match(summary.stalled.reason, /judge failed: Judge function timed out after 10ms/);
  assert.match(summary.stalled.reason, /--no-judge/);
  const manifest = JSON.parse(await readFile(join(summary.runDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.phases.find((phase) => phase.role === 'judge').status, 'stalled');
});

test('runner resumes with a cached same-SHA judgement without invoking a broken judge', async () => {
  const { root, taskFile, bin } = await judgeFixture({ maxRounds: 1 });
  const initial = await withFixturePath(bin, () => runLoop({ args: { taskFile, cwd: root, yes: true } }));
  assert.equal(initial.stalled.reason, 'round cap reached');
  const state = await RunState.open(join(root, '.loop/runs'), 'task', {}, { resume: true, lock: false });
  const sha = await git(root, 'rev-parse', 'HEAD');
  await state.record({
    judgements: {
      review: {
        2: {
          reviewedSha: sha,
          repeated: true,
          matches: [{ current: 0, previous: 0 }],
          unmatched: [],
          judge: { name: null, kind: 'command', transport: 'command' },
        },
      },
    },
  });
  await writeFile(join(bin, 'judge.mjs'), "process.stderr.write('should not run'); process.exit(1);\n");
  const resumed = await withFixturePath(bin, () =>
    runLoop({
      args: { taskFile, cwd: root, resume: true, maxRounds: 2, yes: true },
    }),
  );
  assert.equal(resumed.stalled.reason, 'repeated blockers');
});

test('runner records (none) when a judge decision matches no findings', async () => {
  const { root, taskFile, bin } = await judgeFixture({ judge: 'none' });
  const summary = await withFixturePath(bin, () => runLoop({ args: { taskFile, cwd: root, yes: true } }));
  assert.equal(summary.stalled.reason, 'round cap reached');
  const manifest = await manifestFor(summary);
  const entry = manifest.phases.find((phase) => phase.role === 'judge');
  assert.deepEqual(entry.decision.matches, []);
  assert.deepEqual(entry.decision.unmatched, [0]);
  assert.equal(entry.decision.repeated, false);
  assert.equal(entry.matchSummary, '(none)');
});

test('runner includes judge match probabilities in the recorded summary and output', async () => {
  const { root, taskFile, bin } = await judgeFixture({ judge: 'probability' });
  const summary = await withFixturePath(bin, () => runLoop({ args: { taskFile, cwd: root, yes: true } }));
  assert.equal(summary.stalled.reason, 'repeated blockers');
  const manifest = await manifestFor(summary);
  const entry = manifest.phases.find((phase) => phase.role === 'judge');
  assert.deepEqual(entry.decision.matches, [{ current: 0, previous: 0, probability: 0.75 }]);
  assert.equal(entry.decision.repeated, true);
  const expected = 'src/a.mjs:2 — authorization remains missing ↔ src/a.mjs:1 — missing authorization (0.75)';
  assert.equal(entry.matchSummary, expected);
  assert.equal(summary.stalled.output, expected);
});
