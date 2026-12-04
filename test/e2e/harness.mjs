import { execFile, spawn } from 'node:child_process';
import { appendFile, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson, waitForFile, writeJson } from './fake-agent.mjs';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const cli = join(repoRoot, 'bin/loop.mjs');
const fakeAgent = fileURLToPath(new URL('fake-agent.mjs', import.meta.url));
const ghStub = fileURLToPath(new URL('gh-stub.mjs', import.meta.url));
const gitStub = fileURLToPath(new URL('git-stub.mjs', import.meta.url));
const fixtureUrl = 'https://github.com/aloop-fixtures/local.git';
const quote = (path) => "'" + path.replaceAll("'", "'\\''") + "'";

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

export async function makeFixture(root, { files = {}, config = {}, script = {}, scripts = {} } = {}) {
  const cwd = join(await realpath(root), 'repo');
  const homeDir = join(root, 'home');
  const binDir = join(root, 'bin');
  const bare = join(root, 'remote.git');
  const ghLog = join(root, 'gh.jsonl');
  const runsDir = join(cwd, '.loop', 'runs');
  await Promise.all([cwd, homeDir, binDir, bare].map((path) => mkdir(path)));

  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (
      /^(GIT_|ALOOP_|BASH_ENV$|ENV$|NODE_OPTIONS$|GH_TOKEN$|GITHUB_TOKEN$|GH_ENTERPRISE_TOKEN$|GITHUB_ENTERPRISE_TOKEN$)/i.test(
        name,
      )
    ) {
      delete env[name];
    }
  }
  const realGit = (await exec('sh', ['-c', 'command -v git'], { env })).stdout.trim();
  Object.assign(env, {
    HOME: homeDir,
    XDG_CONFIG_HOME: join(homeDir, '.config'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_AUTHOR_NAME: 'Aloop Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.com',
    GIT_COMMITTER_NAME: 'Aloop Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.com',
    PATH: [binDir, dirname(process.execPath), env.PATH].join(delimiter),
    E2E_REAL_GIT: realGit,
    E2E_REMOTE: bare,
    E2E_GH_LOG: ghLog,
    E2E_REMOTE_URL: fixtureUrl,
  });
  const git = async (directory, ...args) => (await exec(realGit, args, { cwd: directory, env })).stdout.trim();

  await writeFile(
    join(binDir, 'gh'),
    `#!/bin/sh
exec ${quote(process.execPath)} ${quote(ghStub)} "$@"
`,
    { mode: 0o755 },
  );
  // Only repository discovery sees a GitHub URL. All Git operations use the
  // real binary and the local bare remote, with other protocols disabled.
  await writeFile(
    join(binDir, 'git'),
    `#!/bin/sh
if [ "$*" = "remote get-url origin" ]; then
  printf '%s\\n' "$E2E_REMOTE_URL"
  exit 0
fi
if [ "$*" = "status --porcelain" ] && [ -n "$E2E_INTERRUPT_MARKER" ] && [ -f "$E2E_INTERRUPT_MARKER.armed" ]; then
  ${quote(process.execPath)} ${quote(gitStub)} "$PPID"
fi
exec "$E2E_REAL_GIT" "$@"
`,
    { mode: 0o755 },
  );
  const gh = (await exec('sh', ['-c', 'command -v gh'], { cwd, env })).stdout.trim();
  if (gh !== join(binDir, 'gh')) throw new Error(`Expected local gh stub, resolved ${gh}`);

  const scriptPaths = {};
  for (const [name, steps] of Object.entries({ default: script, ...scripts })) {
    const path = join(root, `script-${name}.json`);
    await writeJson(path, { ...defaultScript, ...script, ...steps });
    scriptPaths[name] = path;
  }

  await git(cwd, 'init', '-b', 'master', '--template=');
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
  child.stdout.setEncoding('utf8').on('data', (data) => {
    stdout += data;
  });
  child.stderr.setEncoding('utf8').on('data', (data) => {
    stderr += data;
  });
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ args, code, signal, stdout, stderr }));
  });
  if (interruptAt) {
    const reached = await Promise.race([waitForFile(interruptAt).then(() => true), closed.then(() => false)]).catch(
      () => false,
    );
    if (reached) child.kill('SIGKILL');
  }
  return closed;
}
