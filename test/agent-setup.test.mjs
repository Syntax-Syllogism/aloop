import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { nodeHint, runAgentSetup } from '../src/agent-setup.mjs';

const requireModule = createRequire(import.meta.url);

const exec = promisify(execFile);
const bins = {
  aloop: fileURLToPath(new URL('../bin/loop.mjs', import.meta.url)),
  'aloop-eval': fileURLToPath(new URL('../bin/eval.mjs', import.meta.url)),
};

const fakeNpx = `
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const cwd = process.cwd();
const source = args[3];
const skill = args[5];
const agent = args[args.indexOf('--agent') + 1];
const mode = process.env.ALOOP_TEST_INSTALLER;
fs.appendFileSync(process.env.ALOOP_TEST_LOG, JSON.stringify({ args, cwd }) + '\\n');
if (mode === 'cancel') {
  console.log('│  Installation cancelled');
  process.exit(0);
}
if (mode === 'signal') process.exit(130);
if (mode === 'failure') process.exit(7);
if (mode === 'empty') {
  console.log('[]');
  process.exit(0);
}
const destination = path.join(cwd, 'installed skills', agent, skill);
fs.mkdirSync(destination, { recursive: true });
fs.copyFileSync(path.join(source, 'SKILL.md'), path.join(destination, 'SKILL.md'));
if (mode === 'edit') fs.appendFileSync('AGENTS.md', 'Edited while installing.\\r\\n');
if (mode === 'write-failure') fs.mkdirSync('AGENTS.md');
if (args.includes('--json')) {
  console.log(JSON.stringify([{ name: skill, status: 'installed', mode: 'copy', scope: 'project', agents: [agent] }]));
} else {
  console.log('◇  Installed 1 skill ───');
}
`;

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'aloop setup '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'target project');
  const shims = join(root, 'bin with spaces');
  const log = join(root, 'npx.log');
  await mkdir(cwd);
  if (process.platform === 'win32') {
    const npmBin = join(shims, 'node_modules', 'npm', 'bin');
    await mkdir(npmBin, { recursive: true });
    await writeFile(join(npmBin, 'npx-cli.js'), fakeNpx);
    await writeFile(join(shims, 'npx.cmd'), '@exit /b 99\r\n');
  } else {
    await mkdir(shims);
    await writeFile(join(shims, 'npx'), `#!${process.execPath}\n${fakeNpx}`, { mode: 0o755 });
  }
  const instructions = join(cwd, 'AGENTS.md');
  const env = { ...process.env, PATH: `${shims}${delimiter}${process.env.PATH}`, ALOOP_TEST_LOG: log };
  const run = (tool, args, mode = '', envPatch = {}, runCwd = cwd) =>
    exec(process.execPath, [bins[tool], 'agents', 'install', ...args], {
      cwd: runCwd,
      env: { ...env, ALOOP_TEST_INSTALLER: mode, ...envPatch },
    });
  const calls = async () =>
    (await readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  return { cwd, root, instructions, log, run, calls };
}

const selected = ['--agent', 'codex', '--yes'];

test('both setup commands install their own skill in a fresh project and refresh without duplicates', async (t) => {
  const { cwd, instructions, run, calls } = await fixture(t);
  for (const tool of Object.keys(bins)) {
    await run(tool, selected);
    await run(tool, selected);
    const text = await readFile(join(cwd, 'installed skills', 'codex', `${tool}-usage`, 'SKILL.md'), 'utf8');
    assert.match(text, new RegExp(`^name: ${tool}-usage$`, 'm'));
  }
  const text = await readFile(instructions, 'utf8');
  for (const tool of Object.keys(bins)) {
    assert.equal(text.match(new RegExp(`<!-- ${tool}:agents:start -->`, 'g')).length, 1);
    assert.equal(text.match(new RegExp(`<!-- ${tool}:agents:end -->`, 'g')).length, 1);
  }
  const invocations = await calls();
  assert.equal(invocations.length, 4);
  for (const [index, call] of invocations.entries()) {
    const skill = index < 2 ? 'aloop-usage' : 'aloop-eval-usage';
    // Windows runners hand out 8.3 temp paths, while the child reports the long form.
    assert.equal(relative(await realpath(cwd), await realpath(call.cwd)), '');
    assert.deepEqual(call.args.slice(0, 3), ['--yes', 'skills@1.11.0', 'add']);
    assert.equal(relative(fileURLToPath(new URL(`../skills/${skill}/`, import.meta.url)), call.args[3]), '');
    assert.deepEqual(call.args.slice(4), [
      '--skill',
      skill,
      '--project',
      '--copy',
      '--no-lockfile',
      '--no-gitignore',
      '--agent',
      'codex',
      '--yes',
      '--json',
    ]);
  }
  assert.deepEqual((await readdir(cwd)).sort(), ['AGENTS.md', 'installed skills']);
});

test('setup replaces only its old block and preserves CRLF, mode, and edits during installation', async (t) => {
  const { instructions, run } = await fixture(t);
  const start = '<!-- aloop:agents:start -->';
  const end = '<!-- aloop:agents:end -->';
  await writeFile(instructions, `\uFEFF# Keep this\r\n\r\n${start}\r\nold\r\n${end}\r\nMore instructions.\r\n`);
  if (process.platform !== 'win32') await chmod(instructions, 0o640);
  await run('aloop', selected, 'edit');
  const text = await readFile(instructions, 'utf8');
  assert.ok(text.startsWith(`\uFEFF# Keep this\r\n\r\n${start}\r\n## aloop\r\n`));
  assert.ok(text.endsWith(`${end}\r\nMore instructions.\r\nEdited while installing.\r\n`));
  assert.doesNotMatch(text, /(?<!\r)\n|\bold\b/);
  if (process.platform !== 'win32') assert.equal((await stat(instructions)).mode & 0o777, 0o640);
});

test('setup appends to unmanaged instructions and preserves interactive installer selection', async (t) => {
  const { instructions, run, calls } = await fixture(t);
  await writeFile(instructions, '# Project instructions');
  const { stdout } = await run('aloop', ['--agent', 'claude-code']);
  assert.match(stdout, /Installed 1 skill/);
  assert.deepEqual((await calls())[0].args.slice(-2), ['--agent', 'claude-code']);
  assert.match(await readFile(instructions, 'utf8'), /^# Project instructions\n\n<!-- aloop:agents:start -->/);
});

test('help and invalid setup requests do not start npx or mutate the project', async (t) => {
  const { cwd, root, instructions, log, run } = await fixture(t);
  const start = '<!-- aloop:agents:start -->';
  const end = '<!-- aloop:agents:end -->';
  const badContents = [
    start,
    start.slice(0, -3),
    `${end}\n${start}\n`,
    `${start}\n${end}\n${start}\n${end}`,
    Buffer.from([255]),
  ];
  const badDirs = badContents.map((_, index) => (index === 0 ? cwd : join(root, `target project ${index}`)));
  await Promise.all(badDirs.slice(1).map((dir) => mkdir(dir)));

  const evalUsageRun = exec(process.execPath, [bins['aloop-eval'], 'agents'], { cwd });
  const evalUnknownRun = assert.rejects(exec(process.execPath, [bins['aloop-eval'], 'agents', 'unknown'], { cwd }), {
    code: 1,
    stderr: /Unknown agents subcommand: unknown/,
  });
  const helpRuns = Promise.all(
    Object.keys(bins).map(async (tool) => {
      const { stdout } = await run(tool, ['--help'], '', { PATH: '' });
      assert.match(stdout, /agents install.*\n[\s\S]*--agent <id>[\s\S]*--yes/);
    }),
  );
  const invalidRuns = Promise.all([
    assert.rejects(run('aloop', ['--agent', 'codex && echo invalid']), /valid skills agent ID/),
    assert.rejects(run('aloop', ['--agent', 'codex', '--agent', 'claude-code']), /valid skills agent ID/),
    assert.rejects(run('aloop-eval', ['--task-file', 'plan.md']), /Unknown option/),
  ]);
  const badRuns = Promise.all(
    badContents.map(async (bad, index) => {
      const dir = badDirs[index];
      const file = index === 0 ? instructions : join(dir, 'AGENTS.md');
      await writeFile(file, bad);
      await assert.rejects(run('aloop', selected, '', {}, dir), /markers|valid UTF-8/);
      assert.deepEqual(await readFile(file), Buffer.from(bad));
      assert.deepEqual(await readdir(dir), ['AGENTS.md']);
    }),
  );

  const [{ stdout: evalUsage }] = await Promise.all([evalUsageRun, evalUnknownRun]);
  assert.match(evalUsage, /^Usage: aloop-eval agents install/);
  await Promise.all([helpRuns, invalidRuns, badRuns]);
  assert.deepEqual(await readdir(cwd), ['AGENTS.md']);
  await assert.rejects(stat(log), { code: 'ENOENT' });
});

test('setup refuses to replace an AGENTS.md symlink', { skip: process.platform === 'win32' }, async (t) => {
  const { cwd, instructions, log, run } = await fixture(t);
  const target = join(cwd, 'original.md');
  await writeFile(target, 'linked instructions');
  await symlink(target, instructions);
  await assert.rejects(run('aloop', selected), /must be a regular file/);
  assert.equal(await readFile(instructions, 'utf8'), 'linked instructions');
  await assert.rejects(stat(log), { code: 'ENOENT' });
});

test('missing npx, cancellation, and installer failures leave instructions untouched; retry succeeds', async (t) => {
  const { instructions, run } = await fixture(t);
  await writeFile(instructions, 'Keep this file.\n');
  await assert.rejects(run('aloop', selected, '', { PATH: '' }), /Install Node.js .* with npm/);
  await assert.rejects(run('aloop', ['--agent', 'codex'], 'cancel'), { code: 130 });
  await assert.rejects(run('aloop', selected, 'signal'), { code: 130 });
  await assert.rejects(run('aloop', selected, 'failure'), { code: 7 });
  await assert.rejects(run('aloop', selected, 'empty'), /did not confirm/);
  assert.equal(await readFile(instructions, 'utf8'), 'Keep this file.\n');
  await run('aloop', selected);
  assert.match(await readFile(instructions, 'utf8'), /^Keep this file\.\n\n<!-- aloop:agents:start -->/);
});

test('setup reports a completed skill install when writing instructions fails and can finish on retry', async (t) => {
  const { cwd, instructions, run } = await fixture(t);
  await assert.rejects(
    run('aloop-eval', selected, 'write-failure'),
    /Installed aloop-eval-usage, but could not update/,
  );
  const installed = join(cwd, 'installed skills', 'codex');
  assert.deepEqual(await readdir(installed), ['aloop-eval-usage']);
  await rm(instructions, { recursive: true });
  await run('aloop-eval', selected);
  assert.deepEqual(await readdir(installed), ['aloop-eval-usage']);
  assert.match(await readFile(instructions, 'utf8'), /^<!-- aloop-eval:agents:start -->/);
});

test('a failed install names the installer Node.js floor only below it', () => {
  assert.match(nodeHint('22.19.0'), /needs Node\.js 22\.20 or newer; this is 22\.19\.0/);
  assert.match(nodeHint('20.30.0'), /22\.20/);
  assert.equal(nodeHint('22.20.0'), '');
  assert.equal(nodeHint('24.0.0'), '');
});

test('Windows npx resolution uses .exe directly, runs the npm CLI entry through node, and rejects broken shims', async (t) => {
  const originalPlatform = process.platform;
  const originalCwd = process.cwd();
  const originalPath = process.env.PATH;
  const originalPathext = process.env.PATHEXT;
  const originalLog = process.env.ALOOP_TEST_LOG;
  const originalInstaller = process.env.ALOOP_TEST_INSTALLER;
  t.after(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
    process.chdir(originalCwd);
    for (const [key, value] of [
      ['PATH', originalPath],
      ['PATHEXT', originalPathext],
      ['ALOOP_TEST_LOG', originalLog],
      ['ALOOP_TEST_INSTALLER', originalInstaller],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.defineProperty(process, 'platform', { value: 'win32' });
  delete process.env.ALOOP_TEST_INSTALLER;

  const missing = 'npx is unavailable. Install Node.js 22.20 or newer with npm, then make sure npx is on PATH.';
  const source = fileURLToPath(new URL('../skills/aloop-usage/', import.meta.url));
  const expectedInstructions = [
    '<!-- aloop:agents:start -->',
    '## aloop',
    '',
    'Use `aloop doctor` to check prerequisites and `aloop run --task-file <plan.md> --dry-run` to preview a task.',
    'Inspect or resume an existing run with `aloop status <name>` or `aloop run --resume --name <name>`.',
    'See the `aloop-usage` skill for workflows and examples.',
    '<!-- aloop:agents:end -->',
    '',
  ].join('\n');
  const expectedArgs = [
    '--yes',
    'skills@1.11.0',
    'add',
    source,
    '--skill',
    'aloop-usage',
    '--project',
    '--copy',
    '--no-lockfile',
    '--no-gitignore',
    '--agent',
    'codex',
    '--yes',
    '--json',
  ];
  const collector = () => {
    const lines = { logs: [], errors: [] };
    return { lines, log: (line) => lines.logs.push(line), error: (line) => lines.errors.push(line) };
  };

  async function workspace({ shim = 'bin\\npx.CMD', entry = 'none' } = {}) {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'aloop win ')));
    const project = join(root, 'project');
    await mkdir(project);
    let shimPath;
    if (shim) {
      shimPath = join(root, shim);
      await mkdir(dirname(shimPath), { recursive: true });
      if (shim.endsWith('.EXE')) {
        await writeFile(shimPath, `#!${process.execPath}\n${fakeNpx}`, { mode: 0o755 });
      } else {
        await writeFile(shimPath, '@exit /b 99\r\n');
      }
    }
    const entryRoot = shim ? dirname(shimPath) : root;
    const entryPath = join(entryRoot, 'node_modules', 'npm', 'bin', 'npx-cli.js');
    if (entry === 'file') {
      await mkdir(dirname(entryPath), { recursive: true });
      await writeFile(entryPath, fakeNpx);
    } else if (entry === 'dir') {
      await mkdir(entryPath, { recursive: true });
    } else if (entry === 'parent-file') {
      await writeFile(join(entryRoot, 'node_modules'), 'not a directory\n');
    }
    process.chdir(root);
    process.env.PATH = 'bin';
    process.env.PATHEXT = shim?.endsWith('.EXE') ? '.EXE' : '.EXE;.CMD';
    process.env.ALOOP_TEST_LOG = join(root, 'npx.log');
    return { root, project, log: process.env.ALOOP_TEST_LOG, shimPath, entryPath };
  }

  const setup = (ws, output) =>
    runAgentSetup('aloop', ['install', '--agent', 'codex', '--yes'], { cwd: ws.project, output });

  // A Windows .exe shim returned by PATH is executed directly by npxInvocation.
  const exact = await workspace({ shim: 'bin\\npx.EXE' });
  if (originalPlatform === 'win32') {
    // Windows cannot execute a shebang shim named .EXE, so intercept that spawn and emulate fakeNpx in-process.
    const cp = requireModule('node:child_process');
    const { EventEmitter } = requireModule('node:events');
    const fsPromises = requireModule('node:fs');
    const originalSpawn = cp.spawn;
    cp.spawn = (command, args, options) => {
      if (!/npx\.exe$/i.test(command)) return originalSpawn(command, args, options);
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stdout.setEncoding = () => child.stdout;
      process.nextTick(() => {
        const cwd = options.cwd;
        const source = args[3];
        const skill = args[5];
        const agent = args[args.indexOf('--agent') + 1];
        fsPromises.appendFileSync(process.env.ALOOP_TEST_LOG, JSON.stringify({ args, cwd }) + '\n');
        const destination = join(cwd, 'installed skills', agent, skill);
        fsPromises.mkdirSync(destination, { recursive: true });
        fsPromises.copyFileSync(join(source, 'SKILL.md'), join(destination, 'SKILL.md'));
        child.stdout.emit(
          'data',
          JSON.stringify([{ name: skill, status: 'installed', mode: 'copy', scope: 'project', agents: [agent] }]),
        );
        child.emit('close', 0, null);
      });
      return child;
    };
    syncBuiltinESMExports();
    t.after(() => {
      cp.spawn = originalSpawn;
      syncBuiltinESMExports();
    });
  }
  const exactOut = collector();
  assert.equal(await setup(exact, exactOut), 0, JSON.stringify(exactOut.lines));
  assert.deepEqual(exactOut.lines, {
    logs: [`Installed aloop-usage and updated ${join(exact.project, 'AGENTS.md')}.`],
    errors: [],
  });
  assert.equal(await readFile(join(exact.project, 'AGENTS.md'), 'utf8'), expectedInstructions);
  assert.deepEqual(JSON.parse((await readFile(exact.log, 'utf8')).trim()), { args: expectedArgs, cwd: exact.project });

  // A .cmd shim invokes node with the npm npx-cli.js entry point and the same arguments.
  const shim = await workspace({ shim: 'bin\\npx.CMD', entry: 'file' });
  const shimOut = collector();
  assert.equal(await setup(shim, shimOut), 0);
  assert.deepEqual(shimOut.lines, {
    logs: [`Installed aloop-usage and updated ${join(shim.project, 'AGENTS.md')}.`],
    errors: [],
  });
  assert.equal(await readFile(join(shim.project, 'AGENTS.md'), 'utf8'), expectedInstructions);
  assert.equal(
    await readFile(join(shim.project, 'installed skills', 'codex', 'aloop-usage', 'SKILL.md'), 'utf8'),
    await readFile(join(source, 'SKILL.md'), 'utf8'),
  );
  assert.deepEqual(JSON.parse((await readFile(shim.log, 'utf8')).trim()), { args: expectedArgs, cwd: shim.project });

  // A missing entry point, a non-file entry point, and an absent shim all report missing npx.
  for (const options of [
    { shim: 'bin\\npx.CMD', entry: 'none' },
    { shim: 'bin\\npx.CMD', entry: 'dir' },
    { shim: null, entry: 'none' },
  ]) {
    const broken = await workspace(options);
    const brokenOut = collector();
    assert.equal(await setup(broken, brokenOut), 1);
    assert.deepEqual(brokenOut.lines, {
      logs: [],
      errors: [`Setup failed before updating AGENTS.md: ${missing}`],
    });
    await assert.rejects(stat(join(broken.project, 'AGENTS.md')), { code: 'ENOENT' });
  }

  // A filesystem error other than ENOENT while stat-ing the entry point is rethrown unchanged.
  const notDirectory = await workspace({ shim: 'bin\\npx.CMD', entry: 'parent-file' });
  const notDirectoryOut = collector();
  assert.equal(await setup(notDirectory, notDirectoryOut), 1);
  if (originalPlatform === 'win32') {
    // Windows reports ENOENT for lstat under a non-directory parent, which maps to missing npx.
    assert.deepEqual(notDirectoryOut.lines, {
      logs: [],
      errors: [`Setup failed before updating AGENTS.md: ${missing}`],
    });
  } else {
    assert.deepEqual(notDirectoryOut.lines, {
      logs: [],
      errors: [`Setup failed before updating AGENTS.md: ENOTDIR: not a directory, lstat '${notDirectory.entryPath}'`],
    });
  }
  await assert.rejects(stat(join(notDirectory.project, 'AGENTS.md')), { code: 'ENOENT' });
});
