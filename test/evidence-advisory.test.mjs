import './fast-process-identity.mjs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { parseLoopArgs } from '../bin/loop.mjs';
import { scenarios, pipelineFixture } from './evidence-fixtures.mjs';

test('advisory results still publish when summaries or a selection are unavailable', async (t) => {
  const cases = /** @type {Array<[string, NonNullable<Parameters<typeof pipelineFixture>[1]>, string, RegExp]>} */ ([
    ['missing', { modes: ['missing', 'passed'] }, 'attention', /no summary.json written/],
    ['malformed', { plan: 'malformed' }, 'attention', /invalid-plan/],
    ['incomplete', { plan: 'incomplete' }, 'attention', /invalid-plan/],
    ['agent failure', { plan: 'agent-failure' }, 'attention', /invalid-plan/],
    ['no selection', { plan: 'empty' }, 'none-selected', /No evidence scenarios selected: Docs only/],
    ['flag', {}, 'skipped', /disabled-by-flag/],
  ]);
  for (const [mode, options, expected, message] of cases) {
    await t.test(mode, async (t) => {
      const fixture = await pipelineFixture(t, options);
      const { noEvidence } = parseLoopArgs(mode === 'flag' ? ['--no-evidence'] : []);
      assert.equal((await fixture.run({ noEvidence })).stalled, null);
      const final = await fixture.final();
      assert.equal(final.evidence.outcome, expected);
      assert.match((await fixture.pr()).body, message);
      if (['malformed', 'incomplete', 'agent failure'].includes(mode)) {
        assert.equal((await readFile(fixture.selectionAttempts, 'utf8')).trim().split('\n').length, 2);
        assert.deepEqual(final.evidence.receipts, []);
      }
      if (mode === 'flag') {
        assert.equal((await fixture.run({ resume: true })).stalled, null);
        assert.equal((await fixture.final()).evidence.receipts.length, 2);
      }
    });
  }
});

test('dry run lists configured scenarios without invoking the selector', async (t) => {
  const fixture = await pipelineFixture(t);
  const lines = [];
  const original = console.log;
  console.log = (line) => lines.push(line);
  try {
    assert.equal((await fixture.run({ dryRun: true })).stalled, null);
  } finally {
    console.log = original;
  }
  assert.match(lines.join('\n'), /agent will select scenarios at run time[\s\S]*smoke: Exercise smoke/);
  await assert.rejects(readFile(fixture.selectionAttempts), { code: 'ENOENT' });
});
