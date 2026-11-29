import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const check = fileURLToPath(new URL('../.github/scripts/check-public-tree.mjs', import.meta.url));

test('public release check permits filtered private configs and rejects unexpected root entries', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'aloop-public-tree-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const git = (...args) => exec('git', args, { cwd });
  const verify = (...args) => exec(process.execPath, [check, ...args], { cwd });

  await git('init');
  await mkdir(join(cwd, 'private-loop-configs'));
  await writeFile(join(cwd, 'private-loop-configs', 'luna-terra.config.mjs'), 'export default {};');
  await writeFile(join(cwd, '.gitignore.public'), '/private-loop-configs/\n/.gitignore.public\n');
  await writeFile(join(cwd, 'README.md'), '# Fixture\n');
  await git('add', '.');
  await verify();
  await assert.rejects(verify('--release'), /Unexpected public release root entries:[\s\S]*private-loop-configs/);

  await writeFile(join(cwd, 'internal.config.mjs'), 'export default {};');
  await git('add', 'internal.config.mjs');
  await assert.rejects(verify(), /Unexpected public release root entries:\s*internal\.config\.mjs/);
});
