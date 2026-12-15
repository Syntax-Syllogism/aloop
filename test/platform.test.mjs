import { EventEmitter } from 'node:events';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  quoteWindowsArgument,
  resolveShell,
  resolveWindowsExecutable,
  runCommand,
  WindowsCmdShimArgumentError,
} from '../src/command.mjs';
import { openTerminalInput } from '../src/reporter.mjs';
import { renameReplacing } from '../src/state.mjs';
import { samePath } from '../src/worktree.mjs';
import { mkdir, mkdtemp, open, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';

function fakeChild(pid = 1234) {
  const child = /** @type {any} */ (new EventEmitter());
  child.pid = pid;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.kill = () => {
    child.directlyKilled = true;
    child.emit('close', null, 'SIGKILL');
  };
  return child;
}

test('Windows executable resolution searches PATH in PATHEXT order', () => {
  const checked = [];
  const resolved = resolveWindowsExecutable(
    'claude',
    { PATH: 'C:\\Tools;C:\\Other', PATHEXT: '.EXE;.CMD' },
    {
      fileExists(candidate) {
        checked.push(candidate);
        return candidate === 'C:\\Other\\claude.CMD';
      },
    },
  );

  assert.equal(resolved, 'C:\\Other\\claude.CMD');
  assert.deepEqual(checked, [
    'C:\\Tools\\claude.EXE',
    'C:\\Tools\\claude.CMD',
    'C:\\Other\\claude.EXE',
    'C:\\Other\\claude.CMD',
  ]);
});

test('Windows executable resolution canonicalizes the matched path to its real on-disk casing', () => {
  const resolved = resolveWindowsExecutable(
    'git',
    { PATH: 'C:\\Program Files\\Git\\cmd', PATHEXT: '.EXE;.CMD' },
    {
      // existsSync matches case-insensitively, so the upper-cased ".EXE" candidate hits.
      fileExists: (candidate) => candidate === 'C:\\Program Files\\Git\\cmd\\git.EXE',
      // realpathSync.native reports the actual casing stored on disk.
      realPath: () => 'C:\\Program Files\\Git\\cmd\\git.exe',
    },
  );

  assert.equal(resolved, 'C:\\Program Files\\Git\\cmd\\git.exe');
});

test('Windows executable resolution falls back to the matched candidate when realpath fails', () => {
  const resolved = resolveWindowsExecutable(
    'git',
    { PATH: 'C:\\Program Files\\Git\\cmd', PATHEXT: '.EXE' },
    {
      fileExists: (candidate) => candidate === 'C:\\Program Files\\Git\\cmd\\git.EXE',
      realPath: () => {
        throw Object.assign(new Error('nope'), { code: 'ENOENT' });
      },
    },
  );

  assert.equal(resolved, 'C:\\Program Files\\Git\\cmd\\git.EXE');
});

test('runCommand wraps Windows command shims and leaves POSIX commands unchanged', async () => {
  const calls = [];
  const child = fakeChild();
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    setImmediate(() => child.emit('close', 0, null));
    return child;
  };

  await runCommand('claude', ['--version'], {
    platform: 'win32',
    env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    resolveExecutable: () => 'C:\\Tools\\claude.cmd',
    spawnImpl,
  });
  await runCommand('node', ['--version'], {
    platform: 'win32',
    env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    resolveExecutable: () => 'C:\\Tools\\node.exe',
    spawnImpl,
  });
  await runCommand('script', ['--version'], {
    platform: 'win32',
    env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    resolveExecutable: () => 'C:\\Tools\\script.ps1',
    spawnImpl,
  });

  const posixChild = fakeChild(1235);
  await runCommand('sh', ['-c', 'true'], {
    platform: 'linux',
    spawnImpl: (command, args, options) => {
      calls.push({ command, args, options });
      setImmediate(() => posixChild.emit('close', 0, null));
      return posixChild;
    },
  });

  assert.deepEqual(calls[0].args, ['/d', '/s', '/c', '"C:\\Tools\\claude.cmd --version"']);
  assert.equal(calls[0].command, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(calls[0].options.detached, false);
  assert.equal(calls[0].options.windowsVerbatimArguments, true);
  assert.equal(calls[1].options.windowsVerbatimArguments, false);
  assert.equal(calls[1].command, 'C:\\Tools\\node.exe');
  assert.deepEqual(calls[1].args, ['--version']);
  assert.match(calls[2].command, /powershell\.exe$/i);
  assert.deepEqual(calls[2].args, [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    'C:\\Tools\\script.ps1',
    '--version',
  ]);
  assert.equal(calls[3].command, 'sh');
  assert.deepEqual(calls[3].args, ['-c', 'true']);
  assert.equal(calls[3].options.detached, true);
});

test(
  'Windows launches a PATH-resolved .cmd fixture through ComSpec',
  { skip: process.platform !== 'win32' },
  async () => {
    const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), 'platform-fixtures');
    const result = await runCommand('echo', ['alpha', 'beta'], {
      platform: 'win32',
      cwd: fixtureDir,
      env: { ...process.env, PATH: `${fixtureDir};${process.env.PATH}` },
    });

    assert.equal(result.stdout.trim(), 'platform-fixture alpha beta');
  },
);

test('Windows command shims reject newline-bearing argv before cmd.exe can truncate it', async () => {
  await assert.rejects(
    runCommand('claude', ['-p', 'line one\nline two'], {
      platform: 'win32',
      resolveExecutable: () => 'C:\\Tools\\claude.cmd',
      spawnImpl: () => assert.fail('unsafe command shim must not spawn'),
    }),
    (error) =>
      error instanceof WindowsCmdShimArgumentError &&
      error.code === 'ERR_WINDOWS_CMD_SHIM_ARGUMENT' &&
      /send prompts via stdin/.test(error.message),
  );
});

test('Windows command shims reject command-shell metacharacters before they can be interpreted', async () => {
  for (const metacharacter of ['%', '!', '^', '&', '|', '<', '>', '(', ')']) {
    await assert.rejects(
      runCommand('claude', [`safe${metacharacter}unsafe`], {
        platform: 'win32',
        resolveExecutable: () => 'C:\\Tools\\claude.cmd',
        spawnImpl: () => assert.fail('unsafe command shim must not spawn'),
      }),
      (error) =>
        error instanceof WindowsCmdShimArgumentError &&
        error.code === 'ERR_WINDOWS_CMD_SHIM_ARGUMENT' &&
        /command-shell metacharacter/.test(error.message),
      `expected ${JSON.stringify(metacharacter)} to be rejected`,
    );
  }
});

test('Windows command shims reject resolved paths with cmd.exe metacharacters', async () => {
  for (const metacharacter of ['%', '!', '&']) {
    await assert.rejects(
      runCommand('claude', ['--version'], {
        platform: 'win32',
        resolveExecutable: () => `C:\\Users\\R${metacharacter}D\\claude.cmd`,
        spawnImpl: () => assert.fail('unsafe command shim must not spawn'),
      }),
      (error) =>
        error instanceof WindowsCmdShimArgumentError &&
        error.code === 'ERR_WINDOWS_CMD_SHIM_ARGUMENT' &&
        /shim path or argument.*command-shell metacharacter/.test(error.message),
      `expected resolved path containing ${JSON.stringify(metacharacter)} to be rejected`,
    );
  }
});

test('Windows command shims reject command lines near cmd.exe length limit', async () => {
  await assert.rejects(
    runCommand('claude', ['x'.repeat(8000)], {
      platform: 'win32',
      resolveExecutable: () => 'C:\\Tools\\claude.cmd',
      spawnImpl: () => assert.fail('over-length command shim must not spawn'),
    }),
    (error) => error instanceof WindowsCmdShimArgumentError && /8000 characters/.test(error.message),
  );
});

test('Windows PowerShell shims apply the command-shim invocation guard', async () => {
  const unsafeInvocations = [
    { args: ['line one\nline two'], expectedMessage: /newline/ },
    { args: ['safe&unsafe'], expectedMessage: /command-shell metacharacter/ },
    { args: ['x'.repeat(8000)], expectedMessage: /8000 characters/ },
  ];
  for (const { args, expectedMessage } of unsafeInvocations) {
    await assert.rejects(
      runCommand('script', args, {
        platform: 'win32',
        resolveExecutable: () => 'C:\\Tools\\script.ps1',
        spawnImpl: () => assert.fail('unsafe PowerShell shim must not spawn'),
      }),
      (error) =>
        error instanceof WindowsCmdShimArgumentError &&
        error.code === 'ERR_WINDOWS_CMD_SHIM_ARGUMENT' &&
        expectedMessage.test(error.message),
    );
  }
});

test('Windows executable argv passes through untouched', async () => {
  const child = fakeChild();
  let call;
  await runCommand('claude', ['line one\nline two'], {
    platform: 'win32',
    resolveExecutable: () => 'C:\\Tools\\claude.exe',
    spawnImpl(command, args) {
      call = { command, args };
      setImmediate(() => child.emit('close', 0, null));
      return child;
    },
  });
  assert.deepEqual(call, { command: 'C:\\Tools\\claude.exe', args: ['line one\nline two'] });
});

test('runCommand surfaces unexpected child stdin errors', async () => {
  const child = fakeChild();
  const error = Object.assign(new Error('stdin write failed'), { code: 'EIO' });
  const result = runCommand('agent', [], { platform: 'linux', spawnImpl: () => child });

  child.stdin.destroy(error);

  await assert.rejects(result, (rejection) => rejection === error);
});

test(
  'Windows launches a PATH-resolved .cmd fixture through ComSpec',
  { skip: process.platform !== 'win32' },
  async () => {
    const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), 'platform-fixtures');
    const result = await runCommand('echo', ['alpha', 'beta'], {
      platform: 'win32',
      cwd: fixtureDir,
      env: { ...process.env, PATH: `${fixtureDir};${process.env.PATH}` },
    });

    assert.equal(result.stdout.trim(), 'platform-fixture alpha beta');

    await assert.rejects(
      runCommand('echo', ['alpha&echo unsafe'], {
        platform: 'win32',
        cwd: fixtureDir,
        env: { ...process.env, PATH: `${fixtureDir};${process.env.PATH}` },
      }),
      (error) => error instanceof WindowsCmdShimArgumentError && /command-shell metacharacter/.test(error.message),
    );
  },
);

test('runCommand decodes split UTF-8 independently for stdout and stderr', async () => {
  const child = fakeChild();
  const chunks = { stdout: [], stderr: [] };
  const result = runCommand('fixture', [], {
    spawnImpl: () => child,
    onOutput: (text, stream) => chunks[stream].push(text),
  });
  const euro = Buffer.from('€');
  const snow = Buffer.from('雪');
  child.stdout.write(euro.subarray(0, 2));
  child.stderr.write(snow.subarray(0, 1));
  child.stdout.write(euro.subarray(2));
  child.stderr.write(snow.subarray(1));
  child.stderr.write(euro.subarray(0, 1));
  child.emit('close', 0);
  assert.deepEqual(await result, { stdout: '€', stderr: '雪�', code: 0 });
  assert.deepEqual(chunks, { stdout: ['€'], stderr: ['雪', '�'] });
});

test('Windows command timeouts terminate the whole process tree with taskkill', async () => {
  const child = fakeChild(4321);
  /** @type {any} */
  let taskkill;
  const spawnImpl = (command, args, options) => {
    if (command === 'taskkill') {
      taskkill = { command, args, options };
      return new EventEmitter();
    }
    return child;
  };

  const result = runCommand('claude', [], {
    platform: 'win32',
    timeoutMs: 1,
    resolveExecutable: () => 'C:\\Tools\\claude.exe',
    spawnImpl,
  });
  setTimeout(() => taskkill && child.emit('close', null, 'SIGKILL'), 5);

  await assert.rejects(result, (error) => /** @type {any} */ (error).code === 'ETIMEDOUT');
  assert.deepEqual(taskkill.args, ['/PID', '4321', '/T', '/F']);
  assert.equal(child.directlyKilled, undefined);
});

test('Windows command timeouts fall back when taskkill cannot start', async () => {
  const child = fakeChild(4322);
  const taskkill = /** @type {any} */ (new EventEmitter());
  const spawnImpl = (command) => {
    if (command === 'taskkill') {
      setImmediate(() => taskkill.emit('error', new Error('taskkill unavailable')));
      return taskkill;
    }
    return child;
  };

  await assert.rejects(
    runCommand('claude', [], {
      platform: 'win32',
      timeoutMs: 1,
      resolveExecutable: () => 'C:\\Tools\\claude.exe',
      spawnImpl,
    }),
    (error) => /** @type {any} */ (error).code === 'ETIMEDOUT',
  );
  assert.equal(child.directlyKilled, true);
});

test('Windows command timeouts fall back when taskkill exits unsuccessfully', async () => {
  const child = fakeChild(4323);
  const taskkill = /** @type {any} */ (new EventEmitter());
  const spawnImpl = (command) => {
    if (command === 'taskkill') {
      setImmediate(() => taskkill.emit('close', 1, null));
      return taskkill;
    }
    return child;
  };

  await assert.rejects(
    runCommand('claude', [], {
      platform: 'win32',
      timeoutMs: 1,
      resolveExecutable: () => 'C:\\Tools\\claude.exe',
      spawnImpl,
    }),
    (error) => /** @type {any} */ (error).code === 'ETIMEDOUT',
  );
  assert.equal(child.directlyKilled, true);
});

test('shell resolution defaults to sh -c on POSIX', () => {
  assert.deepEqual(resolveShell({ platform: 'linux' }), { bin: 'sh', flag: '-c' });
  assert.deepEqual(resolveShell({ platform: 'linux', configuredShell: 'bash' }), { bin: 'bash', flag: '-c' });
});

test('shell resolution prefers sh (Git Bash) on Windows when it is on PATH', () => {
  assert.deepEqual(
    resolveShell({
      platform: 'win32',
      resolveExecutable: (command) =>
        command === 'sh' ? 'C:\\Program Files\\Git\\bin\\sh.exe' : 'C:\\Tools\\pwsh.exe',
    }),
    { bin: 'C:\\Program Files\\Git\\bin\\sh.exe', flag: '-c' },
  );
});

test('shell resolution falls back to pwsh, then powershell.exe, when sh is unavailable', () => {
  assert.deepEqual(
    resolveShell({
      platform: 'win32',
      resolveExecutable: (command) => (command === 'pwsh' ? 'C:\\Tools\\pwsh.exe' : null),
    }),
    { bin: 'pwsh', flag: '-Command' },
  );
  assert.deepEqual(resolveShell({ platform: 'win32', resolveExecutable: () => null }), {
    bin: 'powershell.exe',
    flag: '-Command',
  });
});

test('shell resolution couples an explicit shellHint to the matching shell, even over config.shell', () => {
  assert.deepEqual(
    resolveShell({
      platform: 'win32',
      shellHint: 'cmd',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      configuredShell: 'pwsh',
      resolveExecutable: () => 'C:\\Program Files\\Git\\bin\\sh.exe',
    }),
    { bin: 'C:\\Windows\\System32\\cmd.exe', flag: ['/d', '/s', '/c'] },
  );
  assert.deepEqual(
    resolveShell({
      platform: 'win32',
      shellHint: 'pwsh',
      configuredShell: 'cmd.exe',
      resolveExecutable: () => 'C:\\Tools\\pwsh.exe',
    }),
    { bin: 'pwsh', flag: '-Command' },
  );
});

test('shell resolution honors an explicit config.shell override on Windows', () => {
  assert.deepEqual(
    resolveShell({ platform: 'win32', configuredShell: 'cmd.exe', resolveExecutable: () => 'C:\\Tools\\pwsh.exe' }),
    { bin: 'cmd.exe', flag: ['/d', '/s', '/c'] },
  );
  assert.deepEqual(resolveShell({ platform: 'win32', configuredShell: 'powershell.exe' }), {
    bin: 'powershell.exe',
    flag: '-Command',
  });
  assert.deepEqual(resolveShell({ platform: 'win32', configuredShell: 'C:\\Tools\\pwsh.exe' }), {
    bin: 'C:\\Tools\\pwsh.exe',
    flag: '-Command',
  });
});

test('Windows terminal input prefers a TTY and otherwise opens CONIN$', async () => {
  const tty = new PassThrough();
  tty.isTTY = true;
  assert.equal(await openTerminalInput({ platform: 'win32', input: tty }), tty);

  const consoleInput = new PassThrough();
  let requestedPath;
  const opened = openTerminalInput({
    platform: 'win32',
    input: { isTTY: false },
    createInput(path) {
      requestedPath = path;
      setImmediate(() => consoleInput.emit('open'));
      return consoleInput;
    },
  });

  assert.equal(await opened, consoleInput);
  assert.equal(requestedPath, '\\\\.\\CONIN$');
  tty.destroy();
  consoleInput.destroy();
});

test('samePath treats a linked or aliased directory as the same checkout', async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'aloop-same-path-'));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 3 }));
  const real = join(parent, 'long directory name');
  const alias = join(parent, 'alias');
  await mkdir(real);
  // A junction needs no elevation on Windows and, like an 8.3 short name,
  // spells the same directory differently.
  await symlink(real, alias, process.platform === 'win32' ? 'junction' : 'dir');

  assert.equal(await samePath(alias, real), true);
  assert.equal(await samePath(join(real, '.'), real), true);
  assert.equal(await samePath(parent, real), false);
  assert.equal(await samePath(join(parent, 'missing'), join(parent, 'missing')), true);
  assert.equal(await samePath(join(parent, 'missing'), real), false);
});

test('quoteWindowsArgument matches Node and libuv command-line quoting', () => {
  assert.equal(quoteWindowsArgument(''), '""');
  assert.equal(quoteWindowsArgument('--version'), '--version');
  assert.equal(quoteWindowsArgument('C:\\Tools\\claude.cmd'), 'C:\\Tools\\claude.cmd');
  assert.equal(quoteWindowsArgument('C:\\Program Files\\claude.cmd'), '"C:\\Program Files\\claude.cmd"');
  assert.equal(quoteWindowsArgument('model="gpt"'), '"model=\\"gpt\\""');
  assert.equal(quoteWindowsArgument('C:\\dir with space\\'), '"C:\\dir with space\\\\"');
  assert.equal(quoteWindowsArgument('a\\"b'), '"a\\\\\\"b"');
});

test(
  'a cmd shim whose path contains a space runs with its arguments intact',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const parent = await mkdtemp(join(tmpdir(), 'aloop-spaced-shim-'));
    t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 3 }));
    const dir = join(parent, 'dir with space');
    await mkdir(dir);
    await writeFile(join(dir, 'echo-args.js'), 'console.log(JSON.stringify(process.argv.slice(2)));\n');
    const shim = join(dir, 'echo-args.cmd');
    await writeFile(shim, `@"${process.execPath}" "%~dp0echo-args.js" %*\r\n`);

    const args = ['--version', 'two words', 'model="gpt"', ''];
    const { stdout } = await runCommand(shim, args);
    assert.deepEqual(JSON.parse(stdout), args);
  },
);

test('renameReplacing waits for a reader to release the target on Windows', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'aloop-rename-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = join(dir, 'state.json');
  await writeFile(target, 'old');
  await writeFile(`${target}.tmp`, 'new');
  // An open handle is what `aloop watch` holds while it reads state.json; on
  // Windows it makes a plain rename onto the file fail with EPERM.
  const reader = await open(target, 'r');
  const released = new Promise((resolveRelease) => setTimeout(resolveRelease, 60)).then(() => reader.close());
  await renameReplacing(`${target}.tmp`, target);
  await released;
  assert.equal(await readFile(target, 'utf8'), 'new');
});

test(
  'renameReplacing gives up after its retries while the target stays open',
  { skip: process.platform !== 'win32' && 'POSIX renames replace open files' },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'aloop-rename-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const target = join(dir, 'state.json');
    await writeFile(target, 'old');
    await writeFile(`${target}.tmp`, 'new');
    const reader = await open(target, 'r');
    try {
      await assert.rejects(renameReplacing(`${target}.tmp`, target, { delays: [1, 1] }), { code: 'EPERM' });
    } finally {
      await reader.close();
    }
    assert.equal(await readFile(target, 'utf8'), 'old');
  },
);

test('renameReplacing does not retry errors other than a held Windows target', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aloop-rename-'));
  try {
    const started = Date.now();
    // A long delay proves the ENOENT path never waits; win32 is forced so the
    // retry branch is reachable on every platform.
    await assert.rejects(
      renameReplacing(join(dir, 'missing.tmp'), join(dir, 'state.json'), { platform: 'win32', delays: [5_000] }),
      { code: 'ENOENT' },
    );
    assert.ok(Date.now() - started < 2_000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
