import './fast-process-identity.mjs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GitFacade } from '../src/git.mjs';
import { publish } from '../src/publish.mjs';
import { runLoop } from '../src/pipeline.mjs';
import { git, repoFixture } from './loop-fixtures.mjs';

const exec = promisify(execFile);

async function detectHermeticIntegrationRuntime() {
  const image = process.env.ALOOP_HERMETIC_IMAGE;
  if (!image) return null;
  const configuredRuntime = process.env.ALOOP_HERMETIC_RUNTIME;
  const runtimes = configuredRuntime ? [configuredRuntime] : ['docker', 'podman'];
  for (const runtime of runtimes) {
    try {
      await exec(runtime, ['info'], { timeout: 5_000 });
      await exec(runtime, ['image', 'inspect', image], { timeout: 5_000 });
      await exec(
        runtime,
        ['run', '--rm', image, 'sh', '-c', 'command -v git >/dev/null && command -v wget >/dev/null'],
        { timeout: 10_000 },
      );
      return { runtime, image };
    } catch {
      // Try the next installed runtime; capability-gated tests must stay green
      // on machines without a daemon or a suitable test image.
    }
  }
  return null;
}

test('hermetic publishing rejects in-process custom backends', async () => {
  const runDir = await mkdtemp(join(tmpdir(), 'loop-publish-'));
  await writeFile(join(runDir, 'pr.md'), 'Title: Hermetic backend\n\nThe backend must be isolated.\n');
  let called = false;

  await assert.rejects(
    publish({
      git: {
        cwd: runDir,
        async push() {
          called = true;
        },
        async lsRemote() {
          return 'a'.repeat(40);
        },
      },
      remote: 'origin',
      branch: 'feat/example',
      base: 'master',
      prBodyPath: join(runDir, 'pr.md'),
      approvedSha: 'a'.repeat(40),
      env: { PATH: '/bin', GH_TOKEN: 'secret' },
      backend: {
        async precheck() {},
        async view() {
          return null;
        },
        async create() {},
        async update() {},
      },
    }),
    /does not support in-process custom backends/,
  );
  assert.equal(called, false);
});

test('real hermetic runtime mounts the default worktree and enforces network policy', async (t) => {
  const capability = await detectHermeticIntegrationRuntime();
  if (!capability) {
    assert.ok(!process.env.ALOOP_HERMETIC_IMAGE, 'the configured runtime and image must be usable');
    t.skip('set ALOOP_HERMETIC_IMAGE to a local Docker/Podman image containing git, sh, and wget');
    return;
  }

  const server = createServer((request, response) => {
    response.end(request.url === '/hermetic-probe' ? 'ok\n' : 'not found\n');
  });
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', () => resolvePromise()));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-hermetic-trees-'));
  const commitCommand = [
    'git config --global --add safe.directory "$PWD"',
    'printf "committed\\n" > hermetic-commit.txt',
    'git add hermetic-commit.txt',
    'git commit -m "feat: hermetic integration commit"',
  ].join(' && ');
  const deniedNetworkCommand = `if wget -q -T 3 -O /dev/null http://127.0.0.1:${port}/hermetic-probe; then exit 1; else exit 0; fi`;
  const allowedNetworkCommand = `wget -q -T 3 -O /dev/null http://127.0.0.1:${port}/hermetic-probe`;
  const { root } = await repoFixture({
    config: `export default {
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
  adapters: {
    commit: { command: () => ({ command: 'sh', args: ['-c', ${JSON.stringify(commitCommand)}] }) },
    deny: { command: () => ({ command: 'sh', args: ['-c', ${JSON.stringify(deniedNetworkCommand)}] }) },
    allow: { command: () => ({ command: 'sh', args: ['-c', ${JSON.stringify(allowedNetworkCommand)}] }) },
  },
  engines: { default: 'commit', 'deny-network': 'deny', 'allow-network': 'allow' },
  phases: [
    { name: 'commit', kind: 'agent', prompt: 'implement', permissions: ['write-worktree'], postconditions: [], hermetic: { runtime: ${JSON.stringify(capability.runtime)}, image: ${JSON.stringify(capability.image)}, network: [] } },
    { name: 'deny-network', kind: 'agent', prompt: 'implement', permissions: ['write-worktree'], postconditions: [], hermetic: { runtime: ${JSON.stringify(capability.runtime)}, image: ${JSON.stringify(capability.image)}, network: [] } },
    { name: 'allow-network', kind: 'agent', prompt: 'implement', permissions: ['write-worktree'], postconditions: [], hermetic: { runtime: ${JSON.stringify(capability.runtime)}, image: ${JSON.stringify(capability.image)}, network: ['host'] } },
  ],
};
`,
  });

  try {
    const summary = await runLoop({
      args: { name: 'hermetic-runtime', task: 'exercise the runtime boundary', cwd: root, yes: true },
    });
    assert.equal(summary.stalled, null);
    assert.notEqual(summary.worktree, root);
    assert.equal(await readFile(join(summary.worktree, 'hermetic-commit.txt'), 'utf8'), 'committed\n');
    assert.equal(await git(summary.worktree, 'status', '--porcelain'), '');
    assert.equal(await git(summary.worktree, 'log', '-1', '--format=%s'), 'feat: hermetic integration commit');
  } finally {
    await new Promise((resolvePromise) => server.close(resolvePromise));
  }
});
