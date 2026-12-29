import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { doctor } from '../src/operational-setup.mjs';

const exec = promisify(execFile);

async function git(cwd, ...args) {
  return (await exec('git', args, { cwd })).stdout.trim();
}

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'loop-operational-setup-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await git(root, 'init', '--initial-branch=master');
  await git(root, 'config', 'user.email', 'loop@example.com');
  await git(root, 'config', 'user.name', 'Loop Test');
  await writeFile(join(root, 'README.md'), '# fixture\n');
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', 'chore: init');
  return root;
}

test('doctor reports Windows engine shim kinds for every resolved executable extension', async (t) => {
  const root = await fixture(t);
  const tools = join(root, 'tools');
  await mkdir(tools, { recursive: true });
  const engines = {
    cmdEngine: join(tools, 'engine-a.cmd'),
    batEngine: join(tools, 'engine-b.bat'),
    ps1Engine: join(tools, 'engine-c.ps1'),
    exeEngine: join(tools, 'engine-d.exe'),
    upperEngine: join(tools, 'engine-e.CMD'),
  };
  for (const file of Object.values(engines)) await writeFile(file, '');
  await writeFile(
    join(root, 'loop.config.mjs'),
    `
    export default {
      phases: ['implement', 'docs', 'review', 'address', 'pr-description'],
      engines: {
        default: 'cmdEngine',
        docs: 'batEngine',
        review: 'ps1Engine',
        address: 'exeEngine',
        'pr-description': 'upperEngine',
      },
      adapters: {
        cmdEngine: { command: () => ({ command: ${JSON.stringify(engines.cmdEngine)}, args: [] }) },
        batEngine: { command: () => ({ command: ${JSON.stringify(engines.batEngine)}, args: [] }) },
        ps1Engine: { command: () => ({ command: ${JSON.stringify(engines.ps1Engine)}, args: [] }) },
        exeEngine: { command: () => ({ command: ${JSON.stringify(engines.exeEngine)}, args: [] }) },
        upperEngine: { command: () => ({ command: ${JSON.stringify(engines.upperEngine)}, args: [] }) },
      },
    };
  `,
  );

  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' });
  let result;
  try {
    result = await doctor({ cwd: root });
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
  }

  const byName = new Map(result.checks.map((check) => [check.name, check]));
  assert.deepEqual(byName.get('engine cmdEngine'), {
    name: 'engine cmdEngine',
    ok: true,
    detail: `cmd shim: ${engines.cmdEngine} (prompts use stdin)`,
  });
  assert.deepEqual(byName.get('engine batEngine'), {
    name: 'engine batEngine',
    ok: true,
    detail: `cmd shim: ${engines.batEngine} (prompts use stdin)`,
  });
  assert.deepEqual(byName.get('engine ps1Engine'), {
    name: 'engine ps1Engine',
    ok: true,
    detail: `ps1 shim: ${engines.ps1Engine} (prompts use stdin)`,
  });
  assert.deepEqual(byName.get('engine exeEngine'), {
    name: 'engine exeEngine',
    ok: true,
    detail: `exe: ${engines.exeEngine}`,
  });
  assert.deepEqual(byName.get('engine upperEngine'), {
    name: 'engine upperEngine',
    ok: true,
    detail: `cmd shim: ${engines.upperEngine} (prompts use stdin)`,
  });
});
