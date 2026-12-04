import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { detectPhase, readJson, runScriptedAgent } from './e2e/fake-agent.mjs';

test('scripted reviews advance the cursor and write the verdict to the prompt path', async (t) => {
  const runDir = await mkdtemp(join(tmpdir(), 'aloop-fake-agent-'));
  t.after(() => rm(runDir, { recursive: true, force: true }));
  const review = join(runDir, 'review.md');
  const verdictPath = join(runDir, 'verdict.json');
  const prompt = [
    `Write your prose review to \`${review}\`.`,
    '## Machine-readable verdict',
    `In addition to your prose review, write this JSON to \`${verdictPath}\`.`,
  ].join('\n');
  const blocking = [{ file: 'greet.js', line: 1, issue: 'Add a greeting test.' }];
  const script = { review: [{ verdict: 'CHANGES_REQUESTED', blocking }, { verdict: 'APPROVED' }] };
  const options = { prompt, script, runDir, cwd: runDir };

  assert.equal(await runScriptedAgent(options), 0);
  assert.deepEqual(await readJson(verdictPath), {
    verdict: 'CHANGES_REQUESTED',
    summary: 'CHANGES_REQUESTED',
    blocking,
  });
  assert.equal(await runScriptedAgent(options), 0);
  assert.deepEqual(await readJson(verdictPath), { verdict: 'APPROVED', summary: 'APPROVED', blocking: [] });
  assert.deepEqual(await readJson(join(runDir, 'script-cursor.json')), { review: 2 });
  await assert.rejects(runScriptedAgent(options), /No scripted step for review invocation 3/);
});

test('unknown prompt headings produce an actionable error', () => {
  assert.throws(() => detectPhase('A new phase prompt'), /Unknown scripted agent prompt: A new phase prompt/);
});
