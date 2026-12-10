const { spawnSync } = require('node:child_process');
const { existsSync, readFileSync } = require('node:fs');
const { basename } = require('node:path');

const env = process.env;
const tool = env.E2E_STUB_TOOL ?? basename(process.execPath, '.exe').toLowerCase();
// Both Node scripts and Node SEA put user arguments after the first two entries.
const args = process.argv.slice(2);
const matches = (...expected) => args.length === expected.length && expected.every((arg, index) => arg === args[index]);

function run(command, args) {
  const result = spawnSync(command, args, { stdio: 'inherit', windowsHide: true });
  if (result.error) console.error(result.error.message);
  return result.status ?? 1;
}

const fixtureScript = process.execPath.replace(/\.exe$/i, '.mjs');
if (fixtureScript !== process.execPath && existsSync(fixtureScript)) {
  const interpreter = readFileSync(fixtureScript, 'utf8').split('\n', 1)[0].slice(2);
  process.exitCode = run(interpreter, [fixtureScript, ...args]);
} else if (tool === 'git') {
  // Only repository discovery sees a GitHub URL. All Git operations use the local remote.
  if (matches('remote', 'get-url', 'origin')) {
    console.log(env.E2E_REMOTE_URL);
  } else {
    const marker = env.E2E_INTERRUPT_MARKER;
    if (matches('status', '--porcelain') && marker && existsSync(`${marker}.armed`)) {
      run(env.E2E_NODE, [env.E2E_GIT_STUB, String(process.ppid)]);
    }
    process.exitCode = run(env.E2E_REAL_GIT, args);
  }
} else if (tool === 'gh') {
  process.exitCode = run(env.E2E_NODE, [env.E2E_GH_STUB, ...args]);
} else {
  throw new Error(`Unknown e2e stub tool: ${tool}`);
}
