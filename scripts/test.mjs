import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

// A hung test fails after 5 minutes and is named in the output, instead of
// stalling the run until the CI job timeout cancels it with no clue.
const ORIGINAL_ARGS = [
  '--import',
  './test/block-real-engines.mjs',
  '--test',
  '--test-timeout=300000',
  'test/**/*.test.mjs',
];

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
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
