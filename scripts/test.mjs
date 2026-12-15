import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, delimiter, dirname, join } from 'node:path';

// A hung test fails after 5 minutes and is named in the output, instead of
// stalling the run until the CI job timeout cancels it with no clue.
const ORIGINAL_ARGS = [
  '--import',
  './test/block-real-engines.mjs',
  '--test',
  '--test-timeout=300000',
  'test/**/*.test.mjs',
];

// On Windows, `git` normally resolves to Git for Windows' cmd\git.exe, a
// launcher that starts the real mingw64\bin\git.exe as a second process. Every
// Git call in the suite pays for that extra process (tens of milliseconds, and
// the suite makes thousands), so put the real binary first. It is the same Git;
// only the launcher hop and the PATH edits the launcher makes are skipped.
function preferRealGit(env) {
  if (process.platform !== 'win32') return env;
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
  const entries = (env[pathKey] ?? '').split(delimiter).filter(Boolean);
  const launcherDir = entries.find((entry) => existsSync(join(entry, 'git.exe')));
  if (!launcherDir || basename(launcherDir).toLowerCase() !== 'cmd') return env;
  const realDir = join(dirname(launcherDir), 'mingw64', 'bin');
  if (!existsSync(join(realDir, 'git.exe'))) return env;
  return { ...env, [pathKey]: [realDir, ...entries].join(delimiter) };
}

let entries = [];
try {
  entries = JSON.parse(readFileSync('.ss-bot/quarantine.json', 'utf8')).tests;
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

const extraArgs = process.argv.slice(2);
const quarantineModeIndex = extraArgs.indexOf('--quarantined-only');
const quarantinedOnly = quarantineModeIndex !== -1;
if (quarantinedOnly) extraArgs.splice(quarantineModeIndex, 1);

const patternOption = quarantinedOnly ? '--test-name-pattern' : '--test-skip-pattern';
const patterns = entries
  .filter((entry) => entry.adapter === 'node')
  .map(({ name }) => {
    // Node matches the full describe chain and leaf across all test files.
    const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return `${patternOption}=^${escapedName}$`;
  });

if (!quarantinedOnly || patterns.length > 0) {
  // Node stops parsing options at the first test path.
  const args = ORIGINAL_ARGS.toSpliced(-1, 0, ...patterns, ...extraArgs);
  const result = spawnSync(process.execPath, args, {
    stdio: 'inherit',
    env: preferRealGit(process.env),
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
