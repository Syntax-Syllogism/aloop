import { copyFile, link, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gitForWindowsLauncher, whichReal } from './e2e/harness.mjs';
import { buildStubBinaries } from './e2e/sea.mjs';

export async function realGit() {
  const git = await whichReal('git', process.env);
  if (!git) throw new Error('Git is required on PATH');
  return process.platform === 'win32' ? gitForWindowsLauncher(git, process.env) : git;
}

// Use a native executable on Windows so arguments reach the fixture without
// cmd.exe interpretation and Node's execFile can run it directly.
export async function stubCommand(directory, name, source) {
  if (process.platform !== 'win32') {
    const executable = join(directory, name);
    await writeFile(executable, `#!/usr/bin/env node\n${source}`, { mode: 0o755 });
    return executable;
  }

  const executable = join(directory, `${name}.exe`);
  const launcher = join(await buildStubBinaries(), 'gh.exe');
  await writeFile(join(directory, `${name}.mjs`), `#!${process.execPath}\n${source}`);
  try {
    await link(launcher, executable);
  } catch (error) {
    // A fixture may replace the script between invocations of the command.
    if (error.code === 'EEXIST') return executable;
    // Windows runners can reject a hardlink to the cached stub with UNKNOWN (-4094).
    if (!['EXDEV', 'EPERM', 'EACCES', 'UNKNOWN'].includes(error.code)) throw error;
    await copyFile(launcher, executable);
  }
  return executable;
}
