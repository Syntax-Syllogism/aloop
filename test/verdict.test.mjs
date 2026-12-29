import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseVerdict, formatFindings, readVerdict } from '../src/verdict.mjs';

test('readVerdict names the file and shows its start when the JSON is invalid', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'aloop-verdict-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'verdict-round-1.json');
  const body = '{\n  \\"verdict\\": \\"APPROVED\\"\n}\n';
  await writeFile(path, body);
  await assert.rejects(readVerdict(path), (/** @type {Error} */ error) => {
    assert.match(error.message, /not valid JSON/);
    assert.ok(error.message.includes(path));
    assert.ok(error.message.includes(`starts with ${JSON.stringify(body)}`));
    return true;
  });
  await assert.rejects(readVerdict(join(dir, 'missing.json')), /did not write a verdict/);
});

test('parseVerdict fails closed on malformed, empty, and unknown verdicts', () => {
  assert.throws(() => parseVerdict('not json'), /not valid JSON/);
  assert.throws(() => parseVerdict('{"verdict":"LGTM"}'), /must be APPROVED or CHANGES_REQUESTED/);
  assert.throws(() => parseVerdict('{"verdict":"CHANGES_REQUESTED","blocking":[]}'), /lists no blocking findings/);
  assert.throws(
    () => parseVerdict('{"verdict":"APPROVED","blocking":[{"issue":"must fix"}]}'),
    /APPROVED.*1 blocking findings/,
  );
});

test('parseVerdict validates blocking and nit finding shapes', () => {
  const malformedFindings = [
    ['{}', /blocking\[0\] is malformed: expected a non-empty issue or summary string/],
    ['{"issue":"valid","file":1}', /blocking\[0\] is malformed: file must be a string/],
    ['{"issue":"valid","line":"1"}', /blocking\[0\] is malformed: line must be a number/],
  ];

  for (const [finding, message] of malformedFindings) {
    assert.throws(
      () => parseVerdict(`{"verdict":"CHANGES_REQUESTED","blocking":[${finding}]}`),
      /** @type {any} */ (message),
    );
  }
  assert.throws(() => parseVerdict('{"verdict":"APPROVED","nits":[[]]}'), /nits\[0\] is malformed: expected an object/);
  assert.throws(
    () => parseVerdict('{"verdict":"APPROVED","blocking":[{}]}'),
    /blocking\[0\] is malformed: expected a non-empty issue or summary string/,
  );
  assert.doesNotThrow(() => parseVerdict('{"verdict":"APPROVED","blocking":[]}'));
});

test('parseVerdict rejects non-array finding collections', () => {
  assert.throws(() => parseVerdict('{"verdict":"APPROVED","blocking":"must fix"}'), /blocking must be an array/);
  assert.throws(() => parseVerdict('{"verdict":"APPROVED","nits":{}}'), /nits must be an array/);
});

test('parseVerdict tolerates a markdown fence around the JSON', () => {
  const parsed = parseVerdict('```json\n{"verdict":"APPROVED","summary":"ok"}\n```');
  assert.equal(parsed.verdict, 'APPROVED');
  assert.equal(parsed.summary, 'ok');
  assert.deepEqual(parsed.blocking, []);
});

test('formatFindings renders file:line citations', () => {
  const text = formatFindings([{ file: 'src/a.ts', line: 4, issue: 'leaks a handle' }]);
  assert.match(text, /src\/a\.ts:4 — leaks a handle/);
  assert.equal(formatFindings([]), '(none)');
});
