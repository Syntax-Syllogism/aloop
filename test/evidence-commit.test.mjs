import './fast-process-identity.mjs';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { GitFacade } from '../src/git.mjs';
import { pipelineFixture } from './evidence-fixtures.mjs';

test('commit mode publishes one scoped commit and resume reruns from the approved SHA', async (t) => {
  // Uses the shared fixture; shell-backed fake commands on Unix cut subprocess overhead.
  const fixture = await pipelineFixture(t, { dir: 'docs/evidence', modes: ['multiple', 'passed'] });
  const run = await fixture.run();
  assert.equal(run.stalled, null);
  const git = new GitFacade(run.worktree);
  const first = await fixture.final();
  assert.equal(first.evidence.committed, true);
  assert.equal(first.evidence.outcome, 'passed');
  assert.equal(first.evidence.receipts[0].summaryPaths.length, 2);
  assert.equal(first.outputSha, (await fixture.pr()).headRefOid);
  assert.equal(await git.revParse('HEAD^'), first.inputSha);
  const files = (await git.output(['diff', '--name-only', 'HEAD^'])).split('\n');
  assert.equal(files.length, 6);
  assert.ok(files.every((file) => file.startsWith('docs/evidence/')));
  assert.deepEqual(
    await readFile(join(run.worktree, 'docs/evidence/smoke/artifact.bin')),
    Buffer.from([0, 255, 0, 128]),
  );
  const resumed = await fixture.run({ resume: true, from: 'evidence' });
  assert.equal(resumed.stalled, null);
  const second = await fixture.final();
  assert.equal(second.evidence.committed, true, JSON.stringify(second.evidence));
  assert.equal(second.inputSha, first.inputSha);
  assert.notEqual(second.outputSha, first.outputSha);
  assert.equal(await git.revParse('HEAD^'), first.inputSha);
  assert.equal(second.outputSha, (await fixture.pr()).headRefOid);
  assert.equal((await readFile(fixture.selectionAttempts, 'utf8')).trim().split('\n').length, 2);
});

test('a hook that stages code stalls the phase and leaves the offending commit intact', async (t) => {
  const fixture = await pipelineFixture(t, {
    dir: 'docs/evidence',
    modes: ['passed', 'passed'],
    hook: "printf 'hook change\\n' > app.txt && git add -- app.txt",
  });
  const run = await fixture.run();
  assert.match(run.stalled.reason, /evidence commit touched files outside docs\/evidence: app.txt/);
  const git = new GitFacade(run.worktree);
  assert.match(await git.output(['show', 'HEAD:app.txt']), /hook change/);
  assert.equal((await fixture.final()).evidence.committed, false);
  await assert.rejects(fixture.pr(), { code: 'ENOENT' });
});

test('an interrupted commit-mode attempt restores only its pending output and reuses the saved plan', async (t) => {
  const fixture = await pipelineFixture(t, { dir: 'docs/evidence', modes: ['passed', 'passed'] });
  const run = await fixture.run();
  assert.equal(run.stalled, null);
  const final = await fixture.final();
  const git = new GitFacade(run.worktree);
  const statePath = join(fixture.runDir, 'state.json');
  const manifestPath = join(fixture.runDir, 'manifest.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const evidenceStarted = manifest.phases.findIndex(({ evidenceEvent }) => evidenceEvent === 'evidence-started');
  const previousCommit = manifest.phases[evidenceStarted];
  await git.run(['reset', '--hard', final.inputSha]);
  await mkdir(join(run.worktree, 'docs/evidence/smoke'), { recursive: true });
  await writeFile(join(run.worktree, 'docs/evidence/smoke/summary.json'), 'interrupted output');
  await writeFile(statePath, JSON.stringify({ ...state, completed: ['gate', 'review'], status: 'running' }));
  await writeFile(
    manifestPath,
    JSON.stringify({
      ...manifest,
      phases: [
        ...manifest.phases.slice(0, evidenceStarted),
        { ...previousCommit, evidenceReplacesSha: final.outputSha },
      ],
    }),
  );
  assert.equal((await fixture.run({ resume: true })).stalled, null);
  const resumedEvidence = (await fixture.final()).evidence;
  assert.equal(resumedEvidence.outcome, 'passed', JSON.stringify(resumedEvidence));
  assert.equal((await readFile(fixture.selectionAttempts, 'utf8')).trim().split('\n').length, 1);
});
