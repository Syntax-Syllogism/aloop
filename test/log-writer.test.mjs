import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createLogWriter } from '../src/log-writer.mjs';

test('close flushes queued writes in order and reports append errors', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'aloop-log-writer-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'output.log');
  const writer = createLogWriter(path);
  for (let index = 0; index < 100; index += 1) writer.write(`${index}\n`);
  await writer.close();
  assert.deepEqual(
    (await readFile(path, 'utf8')).trimEnd().split('\n').map(Number),
    Array.from({ length: 100 }, (_, index) => index),
  );

  const failingWriter = createLogWriter(join(dir, 'missing', 'output.log'));
  failingWriter.write('first\n');
  failingWriter.write('second\n');
  await assert.rejects(failingWriter.close(), { code: 'ENOENT' });
});
