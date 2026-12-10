import { execFile, spawn } from 'node:child_process';
import { appendFile, copyFile, link, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson, waitForFile, writeJson } from './fake-agent.mjs';
import { promisify } from 'node:util';
import { resolveWindowsExecutable } from '../../src/command.mjs';
import { stubDispatch } from './sea.mjs';

const exec = promisify(execFile);

export const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const cli = join(repoRoot, 'bin/loop.mjs');
const fakeAgent = fileURLToPath(new URL('fake-agent.mjs', import.meta.url));
const ghStub = fileURLToPath(new URL('gh-stub.mjs', import.meta.url));
const gitStub = fileURLToPath(new URL('git-stub.mjs', import.meta.url));
const fixtureUrl = 'https://github.com/aloop-fixtures/local.git';
const quote = (path) => "'" + path.replaceAll("'", "'\\''") + "'";
const windows = process.platform === 'win32';

export async function whichReal(name, env, cwd) {
  if (windows) return resolveWindowsExecutable(name, env);
  return (await exec('sh', ['-c', 'command -v "$1"', 'sh', name], { env, cwd })).stdout.trim();
}

export function gitForWindowsLauncher(git, env) {
  const bin = dirname(git);
  if (basename(bin).toLowerCase() !== 'bin' || !/^(mingw32|mingw64|clangarm64)$/i.test(basename(dirname(bin)))) {
    return git;
  }
  // The Git for Windows launcher makes its bundled shell available to Git's
  // local upload-pack and receive-pack subprocesses without adding it to aloop's PATH.
  return resolveWindowsExecutable(join(bin, '..', '..', 'cmd', 'git.exe'), env) ?? git;
}

function normalizeWindowsPathKeys(env) {
  for (const key of ['PATH', 'PATHEXT']) {
    const value = process.env[key];
    for (const candidate of Object.keys(env)) {
      if (candidate.toUpperCase() === key) delete env[candidate];
    }
    if (value !== undefined) env[key] = value;
  }
}

export const phases = ['implement', 'docs', 'gate', 'review', 'address', 'pr-description', 'publish'];
export const implementation = { write: { 'greet.js': "module.exports = () => 'hello';\n" }, commit: 'feat: greet' };
export const approval = { verdict: 'APPROVED' };
export const description = { writeOut: 'Title: Add greeting\n\nAdds a greeting.\n' };
const defaultScript = {
  implement: [implementation],
  docs: [{ noop: true }],
  review: [approval],
  'pr-description': [description],
};

export async function makeFixture(root, { files = {}, config = {}, script = {}, scripts = {} } = {}, stubBinaries) {
  root = await realpath(root);
  const cwd = join(root, 'repo');
  const homeDir = join(root, 'home');
  const binDir = join(root, 'bin');
  const bare = join(root, 'remote.git');
  const ghLog = join(root, 'gh.jsonl');
  const runsDir = join(cwd, '.loop', 'runs');
  await Promise.all([cwd, homeDir, binDir, bare].map((path) => mkdir(path)));

  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (
      /^(GIT_|ALOOP_|E2E_|BASH_ENV$|ENV$|NODE_OPTIONS$|GH_TOKEN$|GITHUB_TOKEN$|GH_ENTERPRISE_TOKEN$|GITHUB_ENTERPRISE_TOKEN$)/i.test(
        name,
      )
    ) {
      delete env[name];
    }
  }
  if (windows) normalizeWindowsPathKeys(env);
  const gitOnPath = await whichReal('git', env);
  if (!gitOnPath) throw new Error('Git is required on PATH to set up the fixture');
  const realGit = windows ? gitForWindowsLauncher(gitOnPath, env) : gitOnPath;
  Object.assign(env, {
    HOME: homeDir,
    ...(windows ? { USERPROFILE: homeDir } : {}),
    XDG_CONFIG_HOME: join(homeDir, '.config'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: windows ? 'NUL' : '/dev/null',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_AUTHOR_NAME: 'Aloop Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.com',
    GIT_COMMITTER_NAME: 'Aloop Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.com',
    PATH: [binDir, env.PATH, dirname(process.execPath)].join(delimiter),
    E2E_NODE: process.execPath,
    E2E_GIT_STUB: gitStub,
    E2E_GH_STUB: ghStub,
    E2E_REAL_GIT: realGit,
    E2E_REMOTE: bare,
    E2E_GH_LOG: ghLog,
    E2E_REMOTE_URL: fixtureUrl,
  });
  const git = async (directory, ...args) => (await exec(realGit, args, { cwd: directory, env })).stdout.trim();

  for (const tool of ['git', 'gh']) {
    if (windows) {
      const source = join(stubBinaries, `${tool}.exe`);
      const destination = join(binDir, `${tool}.exe`);
      await link(source, destination).catch(() => copyFile(source, destination));
    } else {
      await writeFile(
        join(binDir, tool),
        `#!/bin/sh
E2E_STUB_TOOL=${tool} exec ${quote(process.execPath)} ${quote(stubDispatch)} "$@"
`,
        { mode: 0o755 },
      );
    }
  }
  const gh = await whichReal('gh', env, cwd);
  const expectedGh = join(binDir, windows ? 'gh.exe' : 'gh');
  const foundStub = windows
    ? gh && (await realpath(gh)).toLowerCase() === (await realpath(expectedGh)).toLowerCase()
    : gh === expectedGh;
  if (!foundStub) throw new Error(`Expected local gh stub, resolved ${gh}`);

  const scriptPaths = {};
  for (const [name, steps] of Object.entries({ default: script, ...scripts })) {
    const path = join(root, `script-${name}.json`);
    await writeJson(path, { ...defaultScript, ...script, ...steps });
    scriptPaths[name] = path;
  }

  await git(cwd, 'init', '-b', 'master', '--template=');
  if (windows) await git(cwd, 'config', 'core.longpaths', 'true');
  for (const [name, contents] of Object.entries({
    'greet.js': "module.exports = () => 'TODO';\n",
    'gate-check.js': 'if (require("./greet.js")() !== "hello") process.exit(1);\n',
    ...files,
  })) {
    const path = join(cwd, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents);
  }
  await mkdir(join(cwd, '.git', 'info'), { recursive: true });
  await appendFile(join(cwd, '.git', 'info', 'exclude'), '/.loop/\n');
  await writeFile(
    join(cwd, 'loop.config.mjs'),
    `
import { basename, dirname } from 'node:path';
const scripts = ${JSON.stringify(scriptPaths)};
export default {
  ...${JSON.stringify({
    baseBranch: 'master',
    remote: 'origin',
    worktrees: true,
    phases,
    gate: ['node gate-check.js'],
    timeoutMs: 30_000,
    ...config,
  })},
  adapters: {
    scripted: {
      agentSupport: 'inline',
      command({ prompt, addDirs }) {
        const runDir = addDirs.find(path => dirname(path) === ${JSON.stringify(runsDir)});
        if (!runDir) throw new Error('Missing scripted agent run directory');
        return {
          command: process.execPath,
          args: [${JSON.stringify(fakeAgent)}, scripts[basename(runDir)] ?? scripts.default, runDir],
          input: prompt,
        };
      },
    },
  },
  engines: { default: 'scripted' },
};
`,
  );
  await git(cwd, 'add', '.');
  await git(cwd, 'commit', '-m', 'chore: seed fixture');
  await git(bare, 'init', '--bare', '-b', 'master', '--template=');
  await git(cwd, 'remote', 'add', 'origin', bare);
  await git(cwd, 'push', '--quiet', 'origin', 'master');

  let invocationCount = 0;
  return {
    cwd,
    git,
    runDir: (name) => join(runsDir, name),
    state: (name) => readJson(join(runsDir, name, 'state.json')),
    manifest: (name) => readJson(join(runsDir, name, 'manifest.json')),
    remoteHead: (branch) => git(bare, 'rev-parse', `refs/heads/${branch}`),
    async readGhLog() {
      const contents = await readFile(ghLog, 'utf8').catch((error) => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
      return contents
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    },
    async run(name, args = [], { interruptAt = undefined } = {}) {
      const invocation = ++invocationCount;
      const result = await runCli(
        ['--name', name, '-y', '--quiet', ...(args.length ? args : ['--task', 'Make greet.js return hello.'])],
        { cwd, env: { ...env, E2E_INTERRUPT_MARKER: interruptAt ?? '' }, interruptAt },
      );
      await writeJson(join(root, `cli-${invocation}.json`), result);
      return result;
    },
    async status(name) {
      return runCli(['status', name], { cwd, env });
    },
  };
}

async function runCli(args, { cwd, env, interruptAt = undefined }) {
  const child = spawn(process.execPath, [cli, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  let killedByHarness = false;
  child.stdout.setEncoding('utf8').on('data', (data) => {
    stdout += data;
  });
  child.stderr.setEncoding('utf8').on('data', (data) => {
    stderr += data;
  });
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ args, code, signal, killedByHarness, stdout, stderr }));
  });
  if (interruptAt) {
    const reached = await Promise.race([waitForFile(interruptAt).then(() => true), closed.then(() => false)]).catch(
      () => false,
    );
    if (reached) killedByHarness = child.kill('SIGKILL');
  }
  return closed;
}
