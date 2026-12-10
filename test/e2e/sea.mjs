import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const require = createRequire(import.meta.url);
export const stubDispatch = fileURLToPath(new URL('./stub-dispatch.cjs', import.meta.url));
export const cleanupOptions = { force: true, recursive: true, maxRetries: 10, retryDelay: 200 };

async function hasBinaries(directory) {
  try {
    await Promise.all(['git.exe', 'gh.exe'].map((name) => access(join(directory, name))));
    return true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
}

export async function buildStubBinaries() {
  const hash = createHash('sha256')
    .update(await readFile(stubDispatch))
    .digest('hex')
    .slice(0, 12);
  const cache = join(tmpdir(), 'aloop-e2e-sea');
  const destination = join(cache, `${process.version}-${process.arch}-${hash}`);
  if (await hasBinaries(destination)) return destination;

  await mkdir(cache, { recursive: true });
  const directory = await mkdtemp(`${destination}-`);
  try {
    const gitExe = join(directory, 'git.exe');
    const ghExe = join(directory, 'gh.exe');
    const config = join(directory, 'sea-config.json');
    const blob = join(directory, 'stub.blob');
    const probe = join(directory, 'probe.cjs');
    await writeFile(config, JSON.stringify({ main: stubDispatch, output: blob, disableExperimentalSEAWarning: true }));
    await exec(process.execPath, ['--experimental-sea-config', config]);
    await copyFile(process.execPath, gitExe);
    await exec(process.execPath, [
      require.resolve('postject/dist/cli.js'),
      gitExe,
      'NODE_SEA_BLOB',
      blob,
      '--sentinel-fuse',
      'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
    ]);
    await copyFile(gitExe, ghExe);

    await writeFile(probe, 'console.log(JSON.stringify(process.argv.slice(2)));\n');
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'E2E_STUB_TOOL'),
    );
    Object.assign(env, { E2E_NODE: process.execPath, E2E_GH_STUB: probe });
    const args = ['%s', ':(exclude,literal)foo', 'two words'];
    const { stdout } = await exec(ghExe, args, { env, timeout: 15_000 });
    if (stdout.trim() !== JSON.stringify(args)) throw new Error(`Unexpected SEA stub probe output: ${stdout.trim()}`);
    await Promise.all([config, blob, probe].map((path) => rm(path)));

    // Test files build in parallel on a cold cache. On Windows the loser's rename
    // can fail with EPERM/EBUSY while the winner's rename is still settling or a
    // scanner holds a file, so wait briefly for the winner before giving up.
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(directory, destination);
        return destination;
      } catch (error) {
        if (await hasBinaries(destination)) return destination;
        if (attempt >= 20 || !['EPERM', 'EACCES', 'EBUSY', 'EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  } finally {
    await rm(directory, cleanupOptions);
  }
}
