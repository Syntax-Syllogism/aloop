import './fast-process-identity.mjs';
import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderPrompt } from '../src/prompts.mjs';
import { hashConfig, hashText } from '../src/manifest.mjs';
import { slugFor, RunState } from '../src/state.mjs';
import { openFixtureState } from './loop-fixtures.mjs';

test('slugFor derives a filesystem-safe slug from bare names and paths with various extensions', () => {
  assert.equal(slugFor('/home/j/wiki/work-items/afmt-Clippy_Cleanup.md'), 'afmt-clippy-cleanup');
  assert.equal(slugFor(String.raw`C:\wiki\work-items\my-spec.md`), 'my-spec');
  assert.equal(slugFor('my-spec.txt'), 'my-spec');
  assert.equal(slugFor('/path/to/feature.markdown'), 'feature');
  assert.equal(slugFor('bare-name'), 'bare-name');
  assert.equal(slugFor(null), '');
});

test('manifest hashes are deterministic and ignore function-valued config', async () => {
  const first = { z: 2, nested: { b: 'two', a: 'one' }, adapter: () => 'first' };
  const second = { adapter: () => 'second', nested: { a: 'one', b: 'two' }, z: 2 };
  assert.equal(hashConfig(first), hashConfig(second));
  assert.equal(hashText('same prompt'), hashText('same prompt'));
  assert.notEqual(hashText('same prompt'), hashText('changed prompt'));

  const renderVariables = (taskContext) => ({
    TASK_CONTEXT: taskContext,
    REPO: '/repo',
    BRANCH: 'feat/demo',
    BASE_BRANCH: 'master',
    RUN_DIR: '/run',
    GATE_COMMANDS: 'true',
  });
  const firstRender = await renderPrompt('implement', renderVariables('same task'), {
    projectPromptDir: '/missing-project-prompts',
  });
  const secondRender = await renderPrompt('implement', renderVariables('same task'), {
    projectPromptDir: '/missing-project-prompts',
  });
  const changedRender = await renderPrompt('implement', renderVariables('changed task'), {
    projectPromptDir: '/missing-project-prompts',
  });
  assert.equal(hashText(firstRender.prompt), hashText(secondRender.prompt));
  assert.notEqual(hashText(firstRender.prompt), hashText(changedRender.prompt));
});

test('RunState persists phase completion across reopen', async () => {
  const runs = await mkdtemp(join(tmpdir(), 'loop-runs-'));
  const state = await openFixtureState(runs, 'demo', { branch: 'feat/demo' });
  await state.markComplete('implement');
  const reopened = await openFixtureState(runs, 'demo', {});
  assert.equal(reopened.isComplete('implement'), true);
  assert.equal(reopened.isComplete('review'), false);
  assert.equal(reopened.data.branch, 'feat/demo');
});

test('RunState persists the append-only manifest beside state', async () => {
  const runs = await mkdtemp(join(tmpdir(), 'loop-runs-'));
  const state = await openFixtureState(runs, 'demo', {});
  state.manifest.append({ phase: 'gate', status: 'completed' });
  await state.save();

  const saved = JSON.parse(await readFile(join(state.dir, 'manifest.json'), 'utf8'));
  assert.equal(saved.manifestVersion, 1);
  assert.equal(saved.phases[0].phase, 'gate');
  const reopened = await openFixtureState(runs, 'demo', {});
  assert.equal(reopened.manifest.entries.length, 1);
  assert.equal(reopened.manifest.entries[0].status, 'completed');
});

test('RunState persists the reviewed commit for each verdict round', async () => {
  const runs = await mkdtemp(join(tmpdir(), 'loop-runs-'));
  const state = await openFixtureState(runs, 'demo', {});
  await state.record({
    rounds: { review: 2 },
    reviewedShas: { review: { 1: 'abc123', 2: 'def456' } },
  });
  const reopened = await openFixtureState(runs, 'demo', {});
  assert.deepEqual(reopened.data.reviewedShas.review, { 1: 'abc123', 2: 'def456' });
});

test('a read-only RunState stays in memory and ignores persisted state', async () => {
  const runs = await mkdtemp(join(tmpdir(), 'loop-runs-'));
  const persisted = await openFixtureState(runs, 'demo', { branch: 'feat/saved' });
  await persisted.record({ task: 'saved task' });

  const preview = await openFixtureState(runs, 'demo', { branch: 'feat/planned' }, { readOnly: true });
  assert.equal(preview.data.branch, 'feat/planned');
  assert.equal(preview.data.task, undefined);
  await preview.enterPhase('implement');
  assert.equal(preview.data.currentPhase, undefined);
  assert.equal(JSON.parse(await readFile(persisted.path, 'utf8')).currentPhase, undefined);

  await openFixtureState(runs, 'uncreated', {}, { readOnly: true });
  await assert.rejects(readdir(join(runs, 'uncreated')), { code: 'ENOENT' });
});

test('RunState keeps the last good state and manifest when a temp write is abandoned', async () => {
  const runs = await mkdtemp(join(tmpdir(), 'loop-runs-'));
  const state = await RunState.open(runs, 'demo', {});
  await state.record({ task: 'saved' });
  await state.saveManifest({ task: 'saved' });
  const stateBefore = await readFile(state.path, 'utf8');
  const manifestBefore = await readFile(state.manifestPath, 'utf8');
  await writeFile(`${state.path}.tmp`, '{ incomplete state');
  await writeFile(`${state.manifestPath}.tmp`, '{ incomplete manifest');
  await state.release();

  const reopened = await RunState.open(runs, 'demo', {}, { resume: true });
  assert.equal(reopened.data.task, 'saved');
  assert.equal(await readFile(reopened.path, 'utf8'), stateBefore);
  assert.equal(await readFile(reopened.manifestPath, 'utf8'), manifestBefore);
  assert.equal(reopened.data.schemaVersion, 1);
  assert.match(reopened.data.runId, /^[a-z0-9]+-[0-9a-f]{8}$/);
  await reopened.release();
});

test('RunState rejects a second active open and releases the lock', async () => {
  const runs = await mkdtemp(join(tmpdir(), 'loop-runs-'));
  const state = await RunState.open(runs, 'demo', {});
  assert.ok(state.lockToken?.processIdentity);
  if (process.platform === 'win32') assert.equal(state.lockToken.processIdentity, `win32:${process.pid}`);
  await assert.rejects(RunState.open(runs, 'demo', {}), /Run already active/);
  await state.release();

  const reopened = await RunState.open(runs, 'demo', {}, { resume: true });
  await reopened.release();
});

test('RunState recovers from an interrupted initial lock publication', async () => {
  const runs = await mkdtemp(join(tmpdir(), 'loop-runs-'));
  const runDir = join(runs, 'demo');
  await mkdir(join(runDir, 'lock'), { recursive: true });

  const state = await RunState.open(runs, 'demo', {}, { resume: true });
  assert.ok(state.lockToken, 'the empty lock was replaced with a published owner');
  await state.release();
});

test('RunState serializes concurrent stale-lock takeover', async () => {
  const runs = await mkdtemp(join(tmpdir(), 'loop-runs-'));
  const runDir = join(runs, 'demo');
  const lockDir = join(runDir, 'lock');
  await mkdir(runDir);
  await mkdir(lockDir);
  await writeFile(join(lockDir, 'owner-2147483647-deadbeef'), JSON.stringify({ pid: 2147483647, token: 'deadbeef' }));

  const results = await Promise.allSettled([
    RunState.acquireLock(runDir, 'first'),
    RunState.acquireLock(runDir, 'second'),
  ]);

  const acquired = results.filter(({ status }) => status === 'fulfilled');
  const rejected = results.filter(({ status }) => status === 'rejected');
  assert.equal(acquired.length, 1, 'exactly one contender may take over the stale lock');
  assert.equal(rejected.length, 1, 'the other contender must observe the new active lock');
  assert.match(/** @type {any} */ (rejected[0]).reason.message, /Run already active/);
  await RunState.releaseLock(runDir, /** @type {any} */ (acquired[0]).value);
});

test('RunState refuses unsupported and non-integer state and manifest schema versions', async () => {
  const runs = await mkdtemp(join(tmpdir(), 'loop-runs-'));
  const state = await RunState.open(runs, 'demo', {});
  await state.record({ task: 'saved' });
  await state.release();
  const saved = JSON.parse(await readFile(join(runs, 'demo', 'state.json'), 'utf8'));
  await writeFile(join(runs, 'demo', 'state.json'), JSON.stringify({ ...saved, schemaVersion: 999 }));
  await assert.rejects(RunState.open(runs, 'demo', {}, { resume: true }), /Unsupported state schemaVersion 999/);
  await writeFile(join(runs, 'demo', 'state.json'), JSON.stringify({ ...saved, schemaVersion: 'corrupt' }));
  await assert.rejects(
    RunState.open(runs, 'demo', {}, { resume: true }),
    /Unsupported state schemaVersion corrupt; expected an integer version/,
  );

  const valid = await RunState.open(runs, 'other', {});
  await valid.release();
  await writeFile(join(runs, 'other', 'manifest.json'), JSON.stringify({ schemaVersion: 999, task: 'bad' }));
  await assert.rejects(RunState.open(runs, 'other', {}, { resume: true }), /Unsupported manifest schemaVersion 999/);
});

test('RunState refuses to reuse an existing slug without --resume', async () => {
  const runs = await mkdtemp(join(tmpdir(), 'loop-runs-'));
  const state = await RunState.open(runs, 'demo', {});
  await state.markComplete('gate');
  await state.release();

  await assert.rejects(RunState.open(runs, 'demo', {}), /already contains a run.*--resume.*new --name/);
});
