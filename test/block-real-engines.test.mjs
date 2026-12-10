import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { resolveWindowsExecutable, runCommand } from '../src/command.mjs';
import { whichReal } from './e2e/harness.mjs';

test('aloop resolves blocking CLI stubs before other PATH entries', async (t) => {
  const guard = process.env.ALOOP_TEST_CLI_GUARD;
  assert.ok(guard, 'run tests with --import ./test/block-real-engines.mjs');
  const [first, ...rest] = process.env.PATH.split(delimiter);
  assert.equal(first, guard);

  const later = await realpath(await mkdtemp(join(tmpdir(), 'aloop-test-later-clis-')));
  t.after(() => rm(later, { recursive: true, force: true, maxRetries: 3 }));
  const windows = process.platform === 'win32';
  const resolveCommand = windows ? resolveWindowsExecutable : whichReal;
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH')),
    PATH: [first, later, ...rest].join(delimiter),
  };
  const shimEnv = windows && {
    ...Object.fromEntries(Object.entries(env).filter(([key]) => key.toUpperCase() !== 'PATHEXT')),
    PATHEXT: '.CMD;.EXE',
  };
  for (const command of ['claude', 'codex', 'gh', 'glab']) {
    const executable = windows ? `${command}.cmd` : command;
    await writeFile(join(later, executable), windows ? '@exit /b 0\r\n' : '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const refusal = {
      code: 1,
      stderr: new RegExp(`No fixture stub for ${command}`),
    };
    assert.equal(dirname(await resolveCommand(command, env)), guard);
    await assert.rejects(runCommand(command, [], { env }), refusal);

    const fixtureEnv = shimEnv || env;
    const fixtureFirstPath = [later, process.env.PATH].join(delimiter);
    assert.equal(await resolveCommand(command, { ...fixtureEnv, PATH: fixtureFirstPath }), join(later, executable));
    assert.equal(await resolveCommand(command, fixtureEnv), join(guard, executable));
    if (shimEnv) await assert.rejects(runCommand(command, [], { env: shimEnv }), refusal);
  }
});
