import './fast-process-identity.mjs';
import { stubCommand } from './stub-command.mjs';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { publishingAttestation } from '../src/policy.mjs';
import { runLoop } from '../src/pipeline.mjs';
import { RunState } from '../src/state.mjs';
import { git, judgeFixture, withFixturePath, manifestFor } from './judge-loop-fixtures.mjs';

test('resume continues cached repeated blockers at the same round without repairs', async () => {
  const { root, taskFile, bin } = await judgeFixture({ nextPhase: true });
  const initial = await withFixturePath(bin, () => runLoop({ args: { taskFile, cwd: root, yes: true } }));
  assert.equal(initial.stalled.reason, 'repeated blockers');
  const before = await manifestFor(initial);
  const lines = [];
  const resumed = await withFixturePath(
    bin,
    () =>
      runLoop({
        args: { taskFile, cwd: root, resume: true, onRepeat: 'continue', yes: true },
      }),
    lines,
  );
  assert.equal(resumed.stalled, null);
  const manifest = await manifestFor(resumed);
  const added = manifest.phases.slice(before.phases.length);
  assert.ok(!added.some((entry) => entry.phase === 'address' || entry.role === 'verdict' || entry.round === 3));
  assert.equal(added.find((entry) => entry.role === 'review-override').round, 2);
  assert.equal(added.find((entry) => entry.role === 'judge').action, 'continue');
  assert.ok(lines.includes('  judge (round 2): repeated (1/1 blockers matched) → continue'));
  const state = await RunState.open(join(root, '.loop/runs'), 'task', {}, { resume: true, lock: false });
  assert.equal(state.data.pendingRepairs.review, undefined);
  assert.ok(state.data.completed.includes('review'));
  assert.ok(state.data.completed.includes('finish'));
  assert.ok(added.some((entry) => entry.phase === 'finish' && entry.status === 'completed'));
  assert.equal(publishingAttestation(state, await git(root, 'rev-parse', 'HEAD')).overridden, true);
});

test('resume skips the judge when legacy review entries lack previous blockers and repairs continue', async () => {
  const { root, taskFile, bin } = await judgeFixture({ maxRounds: 1 });
  await withFixturePath(bin, () => runLoop({ args: { taskFile, cwd: root, yes: true } }));
  const state = await RunState.open(join(root, '.loop/runs'), 'task', {}, { resume: true, lock: false });
  for (const entry of state.manifest.entries) {
    if (entry.verdict && typeof entry.verdict === 'object') Reflect.deleteProperty(entry.verdict, 'blocking');
  }
  await state.save();
  const lines = [];
  const summary = await withFixturePath(
    bin,
    () =>
      runLoop({
        args: { taskFile, cwd: root, resume: true, maxRounds: 3, yes: true },
      }),
    lines,
  );
  const manifest = await manifestFor(summary);
  const skippedIndex = manifest.phases.findIndex((entry) => entry.role === 'judge' && entry.round === 2);
  assert.deepEqual(manifest.phases[skippedIndex].decision, { skipped: 'no previous blocking findings' });
  assert.ok(lines.includes('  judge (round 2): skipped (no previous blocking findings)'));
  assert.ok(manifest.phases.slice(skippedIndex + 1).some((entry) => entry.phase === 'address' && entry.round === 2));
});

test('rerunning review clears override findings and cached judge decisions when the new verdict approves', async () => {
  const { root, taskFile, bin } = await judgeFixture({ onRepeat: 'continue' });
  const run = (extra = {}) =>
    withFixturePath(bin, () => runLoop({ args: { taskFile, cwd: root, yes: true, ...extra } }));
  const first = await run();
  assert.equal(first.stalled, null);
  const open = () => RunState.open(join(root, '.loop/runs'), 'task', {}, { resume: true, lock: false });
  const overridden = await open();
  assert.ok(overridden.data.judgements.review[2]);
  assert.equal(overridden.data.unresolvedFindings.length, 1);

  await stubCommand(
    bin,
    'claude',
    `import { readFileSync, writeFileSync } from 'node:fs';
if (process.argv[2] === '--version') process.exit(0);
const prompt = readFileSync(0, 'utf8');
const path = prompt.slice(prompt.indexOf('write this JSON to')).split(String.fromCharCode(96))[1];
if (path) writeFileSync(path, JSON.stringify({ verdict: 'APPROVED', blocking: [] }));
`,
  );
  const resumed = await run({ resume: true, from: 'review' });
  assert.equal(resumed.stalled, null);
  const approved = await open();
  assert.deepEqual(approved.data.unresolvedFindings, []);
  assert.equal(approved.data.judgements.review, undefined);
  assert.equal(publishingAttestation(approved, await git(root, 'rev-parse', 'HEAD')), null);
});
