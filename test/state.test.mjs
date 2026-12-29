import './fast-process-identity.mjs';
import fsPromises, { appendFile, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { RunLockedError, RunState, renameReplacing } from '../src/state.mjs';

async function loadPrivatePathExists(t) {
  const root = await mkdtemp(join(tmpdir(), 'loop-state-source-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'src');
  await cp(fileURLToPath(new URL('../src', import.meta.url)), source, { recursive: true });
  const statePath = join(source, 'state.mjs');
  await appendFile(statePath, '\nexport { pathExists };\n');
  return (await import(pathToFileURL(statePath).href)).pathExists;
}

async function mockLockRename(t, lockPath, code) {
  const originalRename = fsPromises.rename;
  const renameSpy = t.mock.method(fsPromises, 'rename', async (from, to) => {
    if (to === lockPath) {
      throw Object.assign(new Error(`${code}: operation not permitted, rename '${from}' -> '${to}'`), { code });
    }
    return originalRename(from, to);
  });
  syncBuiltinESMExports();
  return () => {
    renameSpy.mock.restore();
    syncBuiltinESMExports();
  };
}

test('pathExists reports existing files and directories as true and missing paths as false', async (t) => {
  const pathExists = await loadPrivatePathExists(t);
  const root = await mkdtemp(join(tmpdir(), 'loop-path-exists-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const present = join(root, 'present.txt');
  await writeFile(present, 'present');

  assert.equal(await pathExists(present), true);
  assert.equal(await pathExists(root), true);
  assert.equal(await pathExists(join(root, 'absent.txt')), false);
  assert.equal(await pathExists(join(root, 'absent', 'nested.txt')), false);
});

test('acquireLock treats a permission error as contention while the lock path exists', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'loop-state-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runDir = join(root, 'demo');
  await mkdir(runDir);
  const ownerToken = await RunState.acquireLock(runDir, 'run-1');
  t.after(() => RunState.releaseLock(runDir, ownerToken));
  const lockPath = join(runDir, 'lock');
  const ownerFile = join(lockPath, `owner-${ownerToken.pid}-${ownerToken.token}`);

  for (const code of ['EPERM', 'EACCES']) {
    const restore = await mockLockRename(t, lockPath, code);
    try {
      await assert.rejects(RunState.acquireLock(runDir, 'run-2'), (error) => {
        assert.ok(error instanceof RunLockedError);
        assert.match(error.message, /Run already active/);
        return true;
      });
      assert.equal(JSON.parse(await readFile(ownerFile, 'utf8')).token, ownerToken.token);
      assert.deepEqual(await readdir(lockPath), [`owner-${ownerToken.pid}-${ownerToken.token}`]);
      assert.deepEqual(await readdir(runDir), ['lock']);
    } finally {
      restore();
    }
  }
});

test('acquireLock surfaces a permission error when the lock path is absent', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'loop-state-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runDir = join(root, 'demo');
  await mkdir(runDir);
  const lockPath = join(runDir, 'lock');

  for (const code of ['EPERM', 'EACCES']) {
    const restore = await mockLockRename(t, lockPath, code);
    try {
      await assert.rejects(RunState.acquireLock(runDir, 'run-1'), (error) => {
        const failure = /** @type {any} */ (error);
        assert.equal(failure.code, code);
        assert.match(failure.message, new RegExp(`^${code}: operation not permitted`));
        return true;
      });
      assert.deepEqual(await readdir(runDir), []);
    } finally {
      restore();
    }
  }
});

function patchRename(t, rename) {
  const original = fsPromises.rename;
  fsPromises.rename = rename;
  syncBuiltinESMExports();
  t.after(() => {
    fsPromises.rename = original;
    syncBuiltinESMExports();
  });
}

function renameError(code) {
  const error = /** @type {Error & { code: string; syscall: string }} */ (
    new Error(`${code}: simulated rename failure`)
  );
  error.code = code;
  error.syscall = 'rename';
  return error;
}

test('renameReplacing retries a Windows rename error until its delay budget runs out', async (t) => {
  let calls = 0;
  patchRename(t, async () => {
    calls += 1;
    throw renameError('EPERM');
  });
  const delays = [0, 0, 0, 0];
  await assert.rejects(
    renameReplacing('/tmp/state.json.tmp', '/tmp/state.json', { platform: 'win32', delays }),
    (error) => {
      assert.ok(error instanceof Error);
      assert.equal(/** @type {{ code?: string }} */ (error).code, 'EPERM');
      assert.equal(/** @type {{ syscall?: string }} */ (error).syscall, 'rename');
      assert.equal(error.message, 'EPERM: simulated rename failure');
      return true;
    },
  );
  assert.equal(calls, delays.length + 1);
});

test('renameReplacing stops retrying after a Windows rename succeeds', async (t) => {
  let calls = 0;
  patchRename(t, async (from, to) => {
    calls += 1;
    assert.equal(from, '/tmp/state.json.tmp');
    assert.equal(to, '/tmp/state.json');
    if (calls < 3) throw renameError(calls === 1 ? 'EPERM' : 'EACCES');
  });

  await renameReplacing('/tmp/state.json.tmp', '/tmp/state.json', { platform: 'win32', delays: [0, 0, 0] });
  assert.equal(calls, 3);
});

test('renameReplacing does not retry outside Windows or for non-retryable errors', async (t) => {
  let calls = 0;
  let code = 'EPERM';
  patchRename(t, async () => {
    calls += 1;
    throw renameError(code);
  });

  await assert.rejects(renameReplacing('/tmp/from', '/tmp/to', { platform: 'linux', delays: [0, 0] }), {
    code: 'EPERM',
    syscall: 'rename',
  });
  assert.equal(calls, 1);

  code = 'ENOENT';
  await assert.rejects(renameReplacing('/tmp/from', '/tmp/to', { platform: 'win32', delays: [0, 0] }), {
    code: 'ENOENT',
  });
  assert.equal(calls, 2);
});

test('renameReplacing replaces the destination file with default options', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'aloop-rename-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const from = join(dir, 'state.json.tmp');
  const to = join(dir, 'state.json');
  await writeFile(from, 'new');
  await writeFile(to, 'old');

  await renameReplacing(from, to);

  assert.equal(await readFile(from, 'utf8').catch(() => null), null);
  assert.equal(await readFile(to, 'utf8'), 'new');
});
