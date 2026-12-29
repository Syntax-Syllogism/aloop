import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeRunMetrics, readRunManifest } from '../src/metrics.mjs';

async function runDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'aloop-metrics-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('readRunManifest parses manifest.json from a run directory', async (t) => {
  const dir = await runDir(t);
  const manifest = { name: 'demo', phases: [{ phase: 'gate', status: 'completed' }], schema: 2 };
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest));
  assert.deepEqual(await readRunManifest(dir), manifest);
});

test('readRunManifest returns null when manifest.json is missing', async (t) => {
  const dir = await runDir(t);
  assert.equal(await readRunManifest(dir), null);
});

test('readRunManifest wraps non-ENOENT read failures with the run directory and cause', async (t) => {
  const dir = await runDir(t);
  const invalid = '{not json';
  await writeFile(join(dir, 'manifest.json'), invalid);
  let parseError = /** @type {Error} */ (new Error());
  try {
    JSON.parse(invalid);
  } catch (error) {
    parseError = /** @type {Error} */ (error);
  }
  await assert.rejects(readRunManifest(dir), (error) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, `Unable to read manifest in ${dir}: ${parseError.message}`);
    const cause = /** @type {{ cause?: Error }} */ (error).cause;
    assert.equal(cause?.name, 'SyntaxError');
    assert.equal(cause?.message, parseError.message);
    return true;
  });
});

test('computeRunMetrics derives review rounds from verdict artifacts when entries lack a round', () => {
  const manifest = {
    entries: [
      {
        phase: 'review',
        role: 'verdict',
        status: 'completed',
        artifacts: ['review-round-2.md', 'verdict-round-2.json'],
        verdict: { verdict: 'APPROVED', blocking: [] },
      },
      {
        phase: 'review',
        role: 'verdict',
        status: 'completed',
        artifacts: ['verdict-round-1.json'],
        verdict: { verdict: 'CHANGES_REQUESTED', blocking: [{ file: 'src/a.mjs', line: 1, issue: 'fix it' }] },
      },
      {
        phase: 'review',
        role: 'verdict',
        status: 'completed',
        artifacts: ['review-round-3.md'],
        verdict: { verdict: 'CHANGES_REQUESTED', blocking: [] },
      },
      {
        phase: 'review',
        role: 'verdict',
        status: 'completed',
        round: 0,
        artifacts: ['verdict-round-4.json'],
        verdict: {
          verdict: 'CHANGES_REQUESTED',
          blocking: [
            { file: 'src/a.mjs', line: 2, issue: 'still broken' },
            { file: 'src/b.mjs', line: 3, issue: 'also broken' },
          ],
        },
      },
      {
        phase: 'review',
        role: 'verdict',
        status: 'completed',
        round: 5,
        verdict: {
          verdict: 'CHANGES_REQUESTED',
          blocking: [
            { file: 'src/a.mjs', line: 2, issue: 'still broken' },
            { file: 'src/b.mjs', line: 3, issue: 'also broken' },
          ],
        },
      },
    ],
  };
  const metrics = computeRunMetrics(manifest);
  assert.deepEqual(metrics.reviewer, {
    rounds: 5,
    approvals: 1,
    changesRequested: 4,
    catchRate: 4 / 5,
    findingsCleared: 3,
    repairRounds: 3,
    findingsClearedPerRound: 1,
  });
  assert.deepEqual(metrics.convergence, {
    roundsToConverge: 2,
    roundsToApproval: 2,
    roundsObserved: 4,
    approved: true,
    roundsToApprovalDistribution: { 2: 1 },
  });
});
