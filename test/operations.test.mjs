import { fastProcessIdentityEnv } from './fast-process-identity.mjs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLoopArgs, runOperationalCommand, watchCommand } from '../bin/loop.mjs';
import { hashConfig, hashText } from '../src/manifest.mjs';
import {
  cancelRun,
  cleanRuns,
  doctor,
  getRun,
  getRunStatus,
  inspectRun,
  listRuns,
  listRunStatuses,
  replayRun,
  watchRuns,
} from '../src/operations.mjs';
import { RunState } from '../src/state.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/loop.mjs', import.meta.url));

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForFile(path) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      return await readFile(path, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  throw new Error(`Timed out waiting for ${path}`);
}

async function git(cwd, ...args) {
  return (await exec('git', args, { cwd })).stdout.trim();
}

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'loop-operations-')));
  await git(root, 'init', '--initial-branch=master');
  await git(root, 'config', 'user.email', 'loop@example.com');
  await git(root, 'config', 'user.name', 'Loop Test');
  await writeFile(join(root, 'README.md'), '# fixture\n');
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', 'chore: init');
  await writeFile(
    join(root, 'loop.config.mjs'),
    "export default { worktrees: false, phases: ['gate'], gate: [{ argv: ['node', '-e', 'process.exit(0)'] }] };\n",
  );
  return root;
}

/** @param {string} root @param {string} name @param {{worktree?: string, branch?: string, worktreeCreated?: boolean}} [options] */
async function completedRun(root, name, { worktree = root, branch = `feat/${name}`, worktreeCreated } = {}) {
  const state = await RunState.open(join(root, '.loop/runs'), name, {
    name,
    branch,
    worktree,
    worktreeCreated,
  });
  state.manifest.append({
    phase: 'gate',
    kind: 'gate',
    role: 'gate',
    status: 'completed',
    inputSha: 'before',
    outputSha: 'after',
    gateReceipts: [{ command: 'true', ok: true }],
    artifacts: ['gate.log'],
  });
  await state.record({
    status: 'completed',
    prUrl: `https://github.com/example/project/pull/${name === 'old' ? 1 : 2}`,
  });
  await state.release();
  return state;
}

test('operational read commands summarize state and manifest evidence', async () => {
  const root = await fixture();
  const state = await completedRun(root, 'demo');
  state.manifest.append({
    phase: 'review',
    role: 'judge',
    round: 2,
    status: 'completed',
    decision: { repeated: true, matches: [{ current: 0, previous: 0 }], unmatched: [] },
    matchSummary: 'src/current.mjs:2 — still missing auth ↔ src/previous.mjs:1 — missing auth',
  });
  await state.save();
  await state.record({
    currentPhase: 'gate',
    agentSettings: { implement: { name: 'claude', model: 'sonnet', effort: 'high' } },
  });

  const [listed] = await listRuns({ cwd: root });
  assert.equal(listed.name, 'demo');
  assert.equal(listed.status, 'completed');
  assert.equal(listed.currentPhase, 'gate');
  assert.equal(listed.gateStatus, 'completed');
  assert.equal(listed.prUrl, 'https://github.com/example/project/pull/2');

  const inspected = await inspectRun('demo', { cwd: root });
  assert.equal(inspected.phases[0].inputSha, 'before');
  assert.deepEqual(inspected.phases[0].gateReceipts, [{ command: 'true', ok: true }]);
  assert.deepEqual(inspected.phases[0].artifacts, ['gate.log']);
  assert.deepEqual(inspected.agentSettings, { implement: { name: 'claude', model: 'sonnet', effort: 'high' } });
  assert.equal(inspected.judge.repeated, true);
  assert.match(inspected.judge.matchSummary, /still missing auth/);

  const output = [];
  await runOperationalCommand(parseLoopArgs(['inspect', 'demo', '--json']), {
    cwd: root,
    output: { log: (line) => output.push(line) },
  });
  assert.deepEqual(JSON.parse(output.join('\n')).agentSettings, {
    implement: { name: 'claude', model: 'sonnet', effort: 'high' },
  });
  const statusOutput = [];
  await runOperationalCommand(parseLoopArgs(['status', 'demo']), {
    cwd: root,
    output: { log: (line) => statusOutput.push(line) },
  });
  assert.ok(statusOutput.some((line) => line.includes('judge    : round 2 repeated')));
  assert.ok(statusOutput.some((line) => line.includes('still missing auth')));
  // A judge that only decided "not repeated" prints no all-zeros stalls line.
  assert.ok(!statusOutput.some((line) => line.startsWith('stalls')));
});

test('metrics output shows judge stall reasons and review overrides', async () => {
  const root = await fixture();
  const stalled = await completedRun(root, 'stalled-judge');
  stalled.manifest.append({
    phase: 'review',
    role: 'judge',
    round: 2,
    status: 'stalled',
    decision: { repeated: true, matches: [{ current: 0, previous: 0 }], unmatched: [] },
  });
  stalled.manifest.append({
    phase: 'review',
    role: 'judge',
    round: 3,
    status: 'stalled',
    failure: { reason: 'timeout' },
  });
  await stalled.save();
  const overridden = await completedRun(root, 'overridden');
  overridden.manifest.append({
    phase: 'review',
    role: 'review-override',
    round: 2,
    status: 'completed',
    reason: 'repeated-blockers',
  });
  await overridden.save();
  await completedRun(root, 'no-judge');

  const output = [];
  await runOperationalCommand(parseLoopArgs(['metrics']), { cwd: root, output: { log: (line) => output.push(line) } });
  assert.ok(
    output.includes('stalls      : 1 repeated-blocker stall(s), 1 failed-closed stall(s), 1 review override(s)'),
  );

  const statusOutput = [];
  await runOperationalCommand(parseLoopArgs(['status', 'no-judge']), {
    cwd: root,
    output: { log: (line) => statusOutput.push(line) },
  });
  assert.ok(!statusOutput.some((line) => line.startsWith('stalls')));
});

test('status, list, and watch prefer the entered phase over the finished manifest phase', async () => {
  const root = await fixture();
  const state = await RunState.open(join(root, '.loop/runs'), 'in-flight', { name: 'in-flight' });
  state.manifest.append({ phase: 'gate', kind: 'gate', status: 'completed' });
  await state.record({ status: 'running' });
  await state.enterPhase('review');
  const startedAt = state.data.phaseStartedAt;
  assert.equal(new Date(startedAt).toISOString(), startedAt);
  const [listed] = await listRuns({ cwd: root });
  assert.equal(listed.currentPhase, 'review');
  assert.equal(listed.phaseStartedAt, startedAt);
  const status = await getRunStatus(join(root, '.loop/runs'), 'in-flight');
  assert.equal(status.phase, 'review');
  assert.equal(status.phaseStartedAt, startedAt);
  const lines = [];
  await runOperationalCommand(parseLoopArgs(['status', 'in-flight']), {
    cwd: root,
    output: { log: (line) => lines.push(line) },
  });
  assert.ok(lines.includes(`phase    : review`));
  assert.ok(lines.includes(`started  : ${startedAt}`));
  const events = [];
  const controller = new AbortController();
  for await (const event of watchRuns({
    repos: [root],
    initial: true,
    signal: controller.signal,
    sleep: async () => controller.abort(),
  }))
    events.push(event);
  assert.equal(events[0].currentPhase, 'review');
  assert.equal(events[0].phaseStartedAt, startedAt);
  await state.release();
});

async function replayableRun(
  root,
  name,
  { promptHash = hashText('Implement demo.'), baseSha = null, worktree = root } = {},
) {
  const state = await RunState.open(join(root, '.loop/runs'), name, { name, worktree });
  const resolvedConfig = { promptDir: '.loop/prompts' };
  state.manifest.append({
    phase: 'implement',
    kind: 'agent',
    role: 'agent',
    status: 'completed',
    inputSha: 'before',
    outputSha: 'after',
    promptHash,
    configHash: hashConfig(resolvedConfig),
    promptInput: {
      template: 'implement',
      templateBody: 'Implement {{TASK}}.',
      variables: { TASK: 'demo' },
      operatorNote: null,
    },
  });
  state.manifest.append({
    phase: 'gate',
    kind: 'gate',
    role: 'gate',
    status: 'completed',
    inputSha: 'after',
    outputSha: 'after',
    configHash: hashConfig(resolvedConfig),
    gateReceipts: [{ command: 'npm test', exitCode: 0 }],
  });
  await state.saveSnapshot({
    baseSha: baseSha ?? (await git(root, 'rev-parse', 'HEAD')),
    configHash: hashConfig(resolvedConfig),
    resolvedConfig,
    worktree,
  });
  await state.record({ status: 'completed' });
  await state.release();
}

test('replay verifies recorded prompt inputs and reconstructs the phase timeline', async () => {
  const root = await fixture();
  await replayableRun(root, 'replayable');

  const result = await replayRun('replayable', { cwd: root });
  assert.equal(result.dryRun, true);
  assert.equal(result.baseSha.available, true);
  assert.equal(result.worktree.available, true);
  assert.equal(result.timeline[0].prompt.status, 'verified');
  assert.deepEqual(result.timeline[1].gateReceipts, [{ command: 'npm test', exitCode: 0 }]);
  assert.deepEqual(result.divergences, []);

  const output = [];
  const cliResult = await runOperationalCommand(parseLoopArgs(['replay', 'replayable', '--json']), {
    cwd: root,
    output: { log: (line) => output.push(line) },
  });
  assert.equal(cliResult.timeline[0].prompt.status, 'verified');
  assert.equal(JSON.parse(output[0]).name, 'replayable');
});

test('replay reports prompt and Git-state divergence without failing', async () => {
  const root = await fixture();
  await replayableRun(root, 'tampered', {
    promptHash: '0'.repeat(64),
    baseSha: 'f'.repeat(40),
    worktree: join(root, 'missing-worktree'),
  });

  const result = await replayRun('tampered', { cwd: root });
  assert.equal(result.timeline[0].prompt.status, 'mismatch');
  assert.deepEqual(
    result.divergences.map((item) => item.type),
    ['base-sha', 'worktree', 'prompt-hash'],
  );
});

test('PR summaries ignore URLs in task and manifest text', async () => {
  const root = await fixture();
  const state = await RunState.open(join(root, '.loop/runs'), 'mentions', { name: 'mentions' });
  await state.record({ task: 'Discuss https://github.com/example/project/pull/99 in the task.' });
  await state.saveManifest({ task: 'Artifact text mentions https://github.com/example/project/pull/100.' });
  await state.release();

  const [listed] = await listRuns({ cwd: root });
  assert.equal(listed.prUrl, null);
});

test('watch tolerates a listed lock owner that cannot be read', { skip: process.platform === 'win32' }, async () => {
  const root = await fixture();
  const state = await RunState.open(join(root, '.loop/runs'), 'released-owner', {}, { lock: false });
  await state.record({ status: 'running' });
  await mkdir(join(state.dir, 'lock'));
  // A dangling link deterministically reproduces ENOENT after readdir listed
  // the owner, as happens when release moves the lock between those reads.
  await symlink(join(state.dir, 'removed-owner'), join(state.dir, 'lock/owner-99999999-cafe'));
  const errors = [];
  const events = [];
  const controller = new AbortController();
  const result = await watchCommand(parseLoopArgs(['watch', '--initial', '--once', '--only', 'status']), {
    cwd: root,
    output: {
      write: (line, callback) => {
        events.push(JSON.parse(line));
        controller.abort();
        callback?.();
      },
      error: (line) => errors.push(line),
    },
    signal: controller.signal,
  });
  assert.equal(result, 0);
  assert.deepEqual(errors, []);
  assert.equal(events[0].type, 'snapshot');
  assert.equal(events[0].status, 'interrupted');
});

test('lock recovery refuses a dead runner with an active command', async () => {
  const root = await fixture();
  const state = await RunState.open(join(root, '.loop/runs'), 'active', { name: 'active' }, { lock: false });
  await state.record({ status: 'running' });
  await mkdir(join(state.dir, 'lock'), { recursive: true });
  const owner = { pid: 99999999, token: 'cafe', runId: state.data.runId };
  await writeFile(join(state.dir, `lock/owner-${owner.pid}-${owner.token}`), `${JSON.stringify(owner)}\n`);
  const command = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  await writeFile(
    join(state.dir, 'active-command.json'),
    `${JSON.stringify({ pid: command.pid, processGroupId: process.platform === 'win32' ? undefined : command.pid })}\n`,
  );

  try {
    await assert.rejects(
      RunState.open(join(root, '.loop/runs'), 'active', { name: 'active' }, { resume: true }),
      /active command/,
    );
  } finally {
    command.kill('SIGKILL');
  }
});

test('cancel marks a run and releases its active lock', async () => {
  const root = await fixture();
  const state = await RunState.open(join(root, '.loop/runs'), 'active', { name: 'active' });
  await state.record({ status: 'running' });
  const result = await cancelRun('active', { cwd: root });

  assert.equal(result.status, 'cancelled');
  const saved = JSON.parse(await readFile(state.path, 'utf8'));
  assert.equal(saved.status, 'cancelled');
  assert.equal(result.lock.active, false);
});

test('cancel leaves a live hermetic run intact when config or runtime validation fails', async (t) => {
  for (const { name, config, error } of [
    { name: 'invalid-config', config: { timeoutMs: -1 }, error: /`timeoutMs` must be an integer/ },
    { name: 'unconfigured-runtime', config: { hermetic: { runtime: 'docker' } }, error: /runtime is not configured/ },
  ]) {
    await t.test(name, async (t) => {
      const root = await fixture();
      t.after(() => rm(root, { recursive: true, force: true }));
      const state = await RunState.open(join(root, '.loop', 'runs'), name, { name }, { lock: false });
      await state.record({ status: 'running' });
      const loopConfig = { phases: ['gate'], gate: [{ argv: ['node', '-e', 'process.exit(0)'] }], ...config };
      await writeFile(join(root, 'loop.config.mjs'), `export default ${JSON.stringify(loopConfig)};`);
      const startProcess = () => {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
        t.after(async () => {
          if (child.exitCode !== null || child.signalCode !== null) return;
          const exited = new Promise((resolve) => child.once('exit', resolve));
          child.kill('SIGKILL');
          await exited;
        });
        return child.pid;
      };
      const runnerPid = startProcess();
      const commandPid = startProcess();
      const owner = { pid: runnerPid, token: 'cafe', runId: state.data.runId };
      const lockDir = join(state.dir, 'lock');
      await mkdir(lockDir);
      const ownerPath = join(lockDir, `owner-${runnerPid}-${owner.token}`);
      await writeFile(ownerPath, JSON.stringify(owner));
      const activeProcessPath = join(state.dir, 'active-command.json');
      const activeProcess = {
        pid: commandPid,
        container: { runtime: 'fixture-runtime', name: 'aloop-00000000-0000-4000-8000-000000000000' },
      };
      await writeFile(activeProcessPath, JSON.stringify(activeProcess));

      await assert.rejects(cancelRun(name, { cwd: root }), error);

      assert.equal(processIsAlive(runnerPid), true, 'runner remains alive');
      assert.equal(processIsAlive(commandPid), true, 'active command remains alive');
      assert.equal(JSON.parse(await readFile(state.path, 'utf8')).status, 'running');
      assert.deepEqual(JSON.parse(await readFile(ownerPath, 'utf8')), owner);
      assert.deepEqual(JSON.parse(await readFile(activeProcessPath, 'utf8')), activeProcess);
    });
  }
});

test(
  'cancel records cancellation after a runner finishes its final state write',
  { skip: process.platform === 'win32' },
  async () => {
    const root = await fixture();
    const state = await RunState.open(join(root, '.loop/runs'), 'racing', { name: 'racing' }, { lock: false });
    await state.record({ status: 'running' });
    const runner = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import { readFileSync, writeFileSync } from 'node:fs';
    process.on('SIGTERM', () => setTimeout(() => {
      const data = JSON.parse(readFileSync(process.env.STATE_PATH, 'utf8'));
      data.status = 'running';
      delete data.cancelledAt;
      delete data.cancelReason;
      writeFileSync(process.env.STATE_PATH, JSON.stringify(data) + '\\n');
      process.exit(0);
    }, 100));
    setInterval(() => {}, 1000);
  `,
      ],
      { env: { ...process.env, STATE_PATH: state.path }, stdio: 'ignore' },
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    const owner = { pid: runner.pid, token: 'a11ce', runId: state.data.runId };
    await mkdir(join(state.dir, 'lock'), { recursive: true });
    await writeFile(join(state.dir, `lock/owner-${owner.pid}-${owner.token}`), `${JSON.stringify(owner)}\n`);

    try {
      await cancelRun('racing', { cwd: root });
      const saved = JSON.parse(await readFile(state.path, 'utf8'));
      assert.equal(saved.status, 'cancelled');
      assert.equal(saved.cancelReason, 'cancelled by operator');
    } finally {
      if (processIsAlive(runner.pid)) runner.kill('SIGKILL');
    }
  },
);

test(
  'cancel stops a command recorded while the runner is shutting down',
  { skip: process.platform === 'win32' },
  async () => {
    const root = await fixture();
    const state = await RunState.open(join(root, '.loop/runs'), 'handoff', { name: 'handoff' }, { lock: false });
    await state.record({ status: 'running' });
    const runner = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    process.on('SIGTERM', () => {
      const command = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
      writeFileSync(join(process.env.RUN_DIR, 'active-command.json'), JSON.stringify({ pid: command.pid, processGroupId: command.pid }) + '\\n');
      process.exit(0);
    });
    process.send('ready');
    setInterval(() => {}, 1000);
  `,
      ],
      { env: { ...process.env, RUN_DIR: state.dir }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
    );
    try {
      await once(runner, 'message');
      const owner = { pid: runner.pid, token: 'a11ce', runId: state.data.runId };
      await mkdir(join(state.dir, 'lock'), { recursive: true });
      await writeFile(join(state.dir, `lock/owner-${runner.pid}-${owner.token}`), `${JSON.stringify(owner)}\n`);

      const result = await cancelRun('handoff', { cwd: root });
      assert.equal(result.status, 'cancelled');
      const activeProcess = JSON.parse((await readFile(join(state.dir, 'active-command.json'))).toString());
      assert.equal(processIsAlive(activeProcess.pid), false);
    } finally {
      if (processIsAlive(runner.pid)) runner.kill('SIGKILL');
    }
  },
);

test('cancel rejects a completed run without changing its status', async () => {
  const root = await fixture();
  const state = await completedRun(root, 'finished');

  await assert.rejects(cancelRun('finished', { cwd: root }), /not active/);
  const saved = JSON.parse(await readFile(state.path, 'utf8'));
  assert.equal(saved.status, 'completed');
});

test(
  'cancel terminates a shell command process group and its child',
  { skip: process.platform === 'win32' },
  async () => {
    const root = await fixture();
    const state = await RunState.open(join(root, '.loop/runs'), 'tree', { name: 'tree' });
    await state.record({ status: 'running' });
    const childPath = join(root, 'child.pid');
    const command = spawn(
      'sh',
      ['-c', `sleep 30 & child=$!; echo $child > ${JSON.stringify(childPath)}; wait $child`],
      {
        detached: true,
        stdio: 'ignore',
      },
    );
    const childPid = Number((await waitForFile(childPath)).trim());
    await writeFile(
      join(state.dir, 'active-command.json'),
      `${JSON.stringify({ pid: command.pid, processGroupId: command.pid })}\n`,
    );

    const result = await cancelRun('tree', { cwd: root });
    assert.equal(result.status, 'cancelled');
    assert.equal(processIsAlive(childPid), false);
  },
);

test('clean previews and then removes only old completed runs', async () => {
  const root = await fixture();
  const old = await completedRun(root, 'old');
  const oldState = JSON.parse(await readFile(old.path, 'utf8'));
  oldState.updatedAt = '2020-01-01T00:00:00.000Z';
  await writeFile(old.path, `${JSON.stringify(oldState)}\n`);
  const recent = await completedRun(root, 'recent');

  const preview = await cleanRuns({ cwd: root, olderThanDays: 30 });
  assert.equal(preview.dryRun, true);
  assert.deepEqual(
    preview.candidates.map((run) => run.name),
    ['old'],
  );

  const cleaned = await cleanRuns({ cwd: root, olderThanDays: 30, yes: true });
  assert.deepEqual(cleaned.removed, ['old']);
  await assert.rejects(readFile(old.path));
  await readFile(recent.path);
});

test('clean removes a completed run worktree before its run directory', async () => {
  const root = await fixture();
  const worktree = await mkdtemp(join(tmpdir(), 'loop-operation-tree-'));
  await git(root, 'worktree', 'add', '-b', 'feat/tree', worktree, 'master');
  const state = await completedRun(root, 'tree', { worktree, branch: 'feat/tree', worktreeCreated: true });
  const saved = JSON.parse(await readFile(state.path, 'utf8'));
  saved.updatedAt = '2020-01-01T00:00:00.000Z';
  await writeFile(state.path, `${JSON.stringify(saved)}\n`);

  const result = await cleanRuns({ cwd: root, olderThanDays: 30, yes: true });
  assert.deepEqual(result.removed, ['tree']);
  await assert.rejects(readFile(join(worktree, 'README.md')));
});

async function completedTree(root, name) {
  const worktree = join(root, 'worktrees', name);
  const branch = `feat/${name}`;
  await git(root, 'worktree', 'add', '-b', branch, worktree, 'master');
  const state = await completedRun(root, name, { worktree, branch, worktreeCreated: true });
  await ageRun(state);
  return { state, worktree, branch };
}

async function ageRun(state) {
  const saved = JSON.parse(await readFile(state.path, 'utf8'));
  saved.updatedAt = '2020-01-01T00:00:00.000Z';
  await writeFile(state.path, `${JSON.stringify(saved)}\n`);
}

test('clean removes missing and clean worktrees while retaining a dirty worktree in a mixed batch', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const missing = await completedTree(root, 'a-missing');
  const dirty = await completedTree(root, 'b-dirty');
  const clean = await completedTree(root, 'c-clean');
  await rm(missing.worktree, { recursive: true });
  await git(dirty.worktree, 'config', 'status.showUntrackedFiles', 'no');
  await writeFile(join(dirty.worktree, 'untracked.txt'), 'keep me');
  assert.match(await git(root, 'worktree', 'list', '--porcelain'), /^prunable /m);

  const result = await cleanRuns({ cwd: root, yes: true });
  assert.deepEqual(result.removed, ['a-missing', 'c-clean']);
  assert.deepEqual(
    result.errors.map(({ name, code }) => ({ name, code })),
    [{ name: 'b-dirty', code: 'dirty-worktree' }],
  );
  assert.deepEqual(result.details, [
    { name: 'a-missing', worktree: 'missing', branch: 'skipped' },
    { name: 'c-clean', worktree: 'removed', branch: 'skipped' },
  ]);
  assert.doesNotMatch(await git(root, 'worktree', 'list', '--porcelain'), /a-missing|c-clean/);
  await assert.rejects(readFile(missing.state.path), { code: 'ENOENT' });
  await assert.rejects(readFile(clean.state.path), { code: 'ENOENT' });
  await readFile(dirty.state.path);
  assert.equal(await readFile(join(dirty.worktree, 'untracked.txt'), 'utf8'), 'keep me');

  const forced = await cleanRuns({ cwd: root, yes: true, force: true });
  assert.deepEqual(forced.removed, ['b-dirty']);
  assert.deepEqual(forced.errors, []);
  assert.equal(forced.force, true);
  await assert.rejects(readFile(dirty.state.path), { code: 'ENOENT' });
  await assert.rejects(readFile(join(dirty.worktree, 'untracked.txt')), { code: 'ENOENT' });
});

test('clean keeps an existing unregistered directory and recognizes symlinked worktree paths', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const unregistered = join(root, 'unregistered');
  await mkdir(unregistered);
  await writeFile(join(unregistered, 'file'), 'keep me');
  const state = await completedRun(root, 'orphan', { worktree: unregistered, worktreeCreated: true });
  await ageRun(state);

  const alias = join(root, 'alias');
  await symlink(root, alias, 'junction');
  const worktree = join(root, 'tree');
  await git(root, 'worktree', 'add', '-b', 'feat/linked', worktree, 'master');
  await ageRun(await completedRun(root, 'linked', { worktree: join(alias, 'tree'), worktreeCreated: true }));
  await ageRun(await completedRun(root, 'main', { worktree: alias }));

  const result = await cleanRuns({ cwd: alias, yes: true, force: true });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.details, [
    { name: 'linked', worktree: 'removed', branch: 'skipped' },
    { name: 'main', worktree: 'none', branch: 'skipped' },
    { name: 'orphan', worktree: 'unregistered-dir', branch: 'skipped' },
  ]);
  await assert.rejects(readFile(state.path), { code: 'ENOENT' });
  assert.equal(await readFile(join(unregistered, 'file'), 'utf8'), 'keep me');
  assert.equal(await git(root, 'branch', '--show-current'), 'master');
});

test('clean --branches deletes only branches whose tips are covered by a merge', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  await git(root, 'remote', 'add', 'forge', 'https://github.com/example/project.git');
  const local = await completedTree(root, 'local');
  await git(local.worktree, 'commit', '--allow-empty', '-m', 'local change');
  await git(root, 'merge', '--no-ff', local.branch);
  const heads = {};
  for (const name of ['squashed', 'advanced', 'older', 'unmerged', 'wrong-base']) {
    const tree = await completedTree(root, name);
    await git(tree.worktree, 'commit', '--allow-empty', '-m', 'feature change');
    if (name !== 'unmerged') heads[tree.branch] = await git(tree.worktree, 'rev-parse', 'HEAD');
    if (name === 'advanced') await git(tree.worktree, 'commit', '--allow-empty', '-m', 'new local change');
    if (name === 'older') {
      await git(tree.worktree, 'commit', '--allow-empty', '-m', 'additional merged change');
      heads[tree.branch] = await git(tree.worktree, 'rev-parse', 'HEAD');
      await git(tree.worktree, 'reset', '--hard', 'HEAD^');
    }
  }
  await git(root, 'worktree', 'add', '-b', 'feat/checked', join(root, 'checked'));
  await ageRun(await completedRun(root, 'checked'));
  await ageRun(await completedRun(root, 'missing'));
  await ageRun(await completedRun(root, 'base', { branch: 'master' }));
  const precheckLog = join(root, 'prechecks');
  await writeFile(
    join(root, 'loop.config.mjs'),
    `
    import { appendFile } from 'node:fs/promises';
    export default { remote: 'forge', publish: { backend: {
      async precheck({ remote }) { await appendFile(${JSON.stringify(precheckLog)}, remote + '\\n'); },
      async mergedRequests({ branch }) {
        const headRefOid = ${JSON.stringify(heads)}[branch];
        return headRefOid ? [{
          state: 'MERGED', headRefOid, baseRefName: branch === 'feat/wrong-base' ? 'other' : 'master',
        }] : null;
      },
    } } };
  `,
  );

  const result = await cleanRuns({
    cwd: root,
    yes: true,
    branches: true,
    onWarning: (warning) => assert.fail(warning),
  });
  assert.deepEqual(result.errors, []);
  assert.equal(result.branches, true);
  assert.equal(await readFile(precheckLog, 'utf8'), 'forge\n');
  assert.deepEqual(Object.fromEntries(result.details.map(({ name, branch }) => [name, branch])), {
    advanced: 'kept-unmerged',
    base: 'skipped',
    checked: 'kept-checked-out',
    local: 'deleted',
    missing: 'kept-missing',
    older: 'deleted',
    squashed: 'deleted',
    unmerged: 'kept-unmerged',
    'wrong-base': 'kept-unmerged',
  });
  assert.equal(
    await git(root, 'for-each-ref', '--format=%(refname:short)', 'refs/heads'),
    'feat/advanced\nfeat/checked\nfeat/unmerged\nfeat/wrong-base\nmaster',
  );
});

test('clean --branches keeps unmerged branches and warns once when forge precheck fails', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  await git(root, 'remote', 'add', 'origin', 'https://github.com/example/project.git');
  for (const name of ['a', 'b']) {
    const tree = await completedTree(root, name);
    await git(tree.worktree, 'commit', '--allow-empty', '-m', 'unmerged');
  }
  const marker = join(root, 'prechecks');
  await writeFile(
    join(root, 'loop.config.mjs'),
    `
    import { appendFile } from 'node:fs/promises';
    export default { publish: { backend: {
      async precheck() {
        await appendFile(${JSON.stringify(marker)}, 'check\\n');
        throw new Error('offline');
      },
      mergedRequests() { throw new Error('lookup should have been skipped'); },
    } } };
  `,
  );
  const warnings = [];
  const result = await cleanRuns({
    cwd: root,
    yes: true,
    branches: true,
    onWarning: (message) => warnings.push(message),
  });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.removed, ['a', 'b']);
  assert.deepEqual(
    result.details.map(({ branch, branchReason }) => [branch, branchReason]),
    [
      ['kept-unmerged', 'offline'],
      ['kept-unmerged', 'offline'],
    ],
  );
  assert.equal(await readFile(marker, 'utf8'), 'check\n');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Warning:.*offline/);
});

test('clean CLI exits 1 for dirty runs and separates failures from removals', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const dirty = await completedTree(root, 'dirty');
  await writeFile(join(dirty.worktree, 'untracked.txt'), 'keep me');
  const args = [cli, 'clean', '--yes'];

  await assert.rejects(exec(process.execPath, args, { cwd: root, env: fastProcessIdentityEnv() }), (error) => {
    assert.ok(error instanceof Error);
    assert.equal(error.code, 1);
    assert.equal(error.stderr, '');
    assert.match(
      error.stdout,
      /^Removed 0 run\(s\)\.\r?\nFailed 1 run\(s\):\r?\n  dirty: Worktree has uncommitted changes/,
    );
    return true;
  });
  await assert.rejects(
    exec(process.execPath, [...args, '--json'], { cwd: root, env: fastProcessIdentityEnv() }),
    (error) => {
      assert.ok(error instanceof Error);
      assert.equal(error.code, 1);
      const result = JSON.parse(error.stdout);
      assert.deepEqual(result.removed, []);
      assert.equal(result.errors[0].code, 'dirty-worktree');
      assert.deepEqual(result.details, []);
      assert.equal(result.force, false);
      assert.equal(result.branches, false);
      return true;
    },
  );
  const missing = await completedTree(root, 'missing');
  await rm(missing.worktree, { recursive: true });
  await completedTree(root, 'clean');
  await assert.rejects(exec(process.execPath, args, { cwd: root, env: fastProcessIdentityEnv() }), (error) => {
    assert.ok(error instanceof Error);
    assert.equal(error.code, 1);
    assert.match(
      error.stdout,
      /^Removed 2 run\(s\)\.\r?\n  clean\r?\n  missing \(worktree already gone\)\r?\nFailed 1 run\(s\):\r?\n  dirty:/,
    );
    return true;
  });
  const { stdout } = await exec(process.execPath, [...args, '--force'], { cwd: root, env: fastProcessIdentityEnv() });
  assert.match(stdout, /^Removed 1 run\(s\)\.\r?\n  dirty/);
});

test('clean CLI reports branch cleanup failures for removed runs separately', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  await ageRun(await completedRun(root, 'merged'));
  await git(root, 'branch', 'feat/merged');
  await writeFile(join(root, '.git', 'refs', 'heads', 'feat', 'merged.lock'), '');
  await assert.rejects(
    exec(process.execPath, [cli, 'clean', '--yes', '--branches'], { cwd: root, env: fastProcessIdentityEnv() }),
    (error) => {
      assert.ok(error instanceof Error);
      assert.equal(error.code, 1);
      assert.equal(error.stderr, '');
      assert.match(
        error.stdout,
        /^Removed 1 run\(s\)\.\r?\n  merged\r?\nBranch cleanup failed for 1 removed run\(s\):\r?\n  merged:/,
      );
      return true;
    },
  );
  assert.deepEqual(await listRuns({ cwd: root }), []);
  assert.equal(await git(root, 'branch', '--list', 'feat/merged'), 'feat/merged');
});

test('operational subcommands parse names and machine-readable options', () => {
  assert.deepEqual(parseLoopArgs(['list', '--json']).command, 'list');
  assert.equal(parseLoopArgs(['status', 'demo', '--json']).runName, 'demo');
  assert.equal(parseLoopArgs(['clean', '--older-than', '14', '--yes']).olderThanDays, 14);
  const clean = parseLoopArgs(['clean', '--yes', '--force', '--branches']);
  assert.equal(clean.force, true);
  assert.equal(clean.branches, true);
  assert.equal(parseLoopArgs(['doctor', '--json']).json, true);
  assert.equal(parseLoopArgs(['replay', 'demo', '--json']).runName, 'demo');
});

test('operational commands honor a custom runsDir and surface a broken config import', async () => {
  const root = await fixture();
  // A config that resolves cleanly but points runs at a non-default directory.
  await writeFile(
    join(root, 'loop.config.mjs'),
    "export default { worktrees: false, phases: ['gate'], gate: [{ argv: ['node', '-e', 'process.exit(0)'] }], runsDir: '.loop/custom-runs' };\n",
  );
  await completedRun(root, 'demo', { branch: 'feat/demo' });
  // completedRun writes under the default .loop/runs; move it to the configured dir.
  await mkdir(join(root, '.loop/custom-runs'), { recursive: true });
  await rename(join(root, '.loop/runs/demo'), join(root, '.loop/custom-runs/demo'));

  const listed = await listRuns({ cwd: root });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].name, 'demo');

  // An existing config whose dependency cannot be resolved must not silently
  // fall back to defaults (and the default runsDir); the load error surfaces.
  await writeFile(
    join(root, 'loop.config.mjs'),
    "import './does-not-exist.mjs';\nexport default { runsDir: '.loop/custom-runs' };\n",
  );
  await assert.rejects(listRuns({ cwd: root }), (error) => /** @type {any} */ (error).code === 'ERR_MODULE_NOT_FOUND');
});

test('doctor keeps configuration errors separate from unavailable tooling', async () => {
  const root = await fixture();
  await writeFile(
    join(root, 'loop.config.mjs'),
    `export default {
  phases: [{ name: 'check', kind: 'agent', prompt: 'docs' }],
  engines: { default: { name: 'missing-engine' } },
  adapters: { 'missing-engine': { command: () => ({ command: ${JSON.stringify(join(root, 'missing-engine'))}, args: [] }) } },
};\n`,
  );

  const result = await doctor({ cwd: root });
  assert.equal(result.checks.find((check) => check.name === 'config').ok, true);
  assert.equal(result.checks.find((check) => check.name === 'engine missing-engine').ok, false);
  assert.equal(result.ok, false);
});

test('watch parsing accepts multiple names and repos and validates watch-only options', () => {
  const args = parseLoopArgs([
    'watch',
    'alpha',
    'beta',
    '--repo',
    '.',
    '--repo',
    '../other',
    '--interval',
    '2',
    '--timeout',
    '1.5m',
    '--only',
    'status',
    '--initial',
  ]);
  assert.deepEqual(args.runNames, ['alpha', 'beta']);
  assert.deepEqual(args.repo, ['.', '../other']);
  assert.equal(args.intervalMs, 2000);
  assert.equal(args.timeoutMs, 90_000);
  assert.equal(args.initial, true);
  assert.throws(() => parseLoopArgs(['watch', '--interval', '0']), /--interval must be a positive number of seconds/);
  assert.throws(() => parseLoopArgs(['watch', '--timeout', 'soon']), /--timeout must be a duration/);
  assert.throws(() => parseLoopArgs(['watch', '--only', 'phase']), /--only must be status/);
  assert.throws(() => parseLoopArgs(['list', '--once']), /only valid with watch/);
  assert.throws(() => parseLoopArgs(['watch', '--format', 'yaml']), /--format must be json or compact/);
  assert.throws(() => parseLoopArgs(['list', '--format', 'compact']), /--format.*only valid with watch/);
});

test('watch snapshots existing runs and coalesces simultaneous status and phase changes', async () => {
  const root = await fixture();
  const state = await RunState.open(join(root, '.loop/runs'), 'watched', { name: 'watched', branch: 'feat/watched' });
  state.manifest.append({ phase: 'implement', kind: 'agent', status: 'completed' });
  await state.record({ status: 'running', currentPhase: 'implement', phaseStartedAt: '2026-09-28T10:00:00.000Z' });
  const controller = new AbortController();
  let sleeps = 0;
  const events = [];
  for await (const event of watchRuns({
    repos: [root],
    initial: true,
    signal: controller.signal,
    intervalMs: 1,
    sleep: async () => {
      sleeps += 1;
      if (sleeps === 1) {
        await state.release();
        state.manifest.append({ phase: 'gate', kind: 'gate', status: 'completed' });
        await state.record({
          status: 'stalled',
          currentPhase: 'gate',
          phaseStartedAt: '2026-09-28T10:01:00.000Z',
          stalled: { phase: 'gate', reason: 'round cap reached', findings: ['private detail'] },
        });
      } else controller.abort();
    },
  }))
    events.push(event);

  assert.equal(events[0].type, 'snapshot');
  assert.deepEqual(
    events.slice(1).map(({ type, from, to }) => ({ type, from, to })),
    [{ type: 'status', from: 'running', to: 'stalled' }],
  );
  assert.equal(events[1].currentPhase, 'gate');
  assert.equal(events[1].phaseStartedAt, '2026-09-28T10:01:00.000Z');
  assert.deepEqual(events[1].stalled, { phase: 'gate', reason: 'round cap reached' });
  assert.equal(JSON.stringify(events[1]).includes('private detail'), false);
  assert.equal(resolve(events[1].repo), resolve(root));
});

test('watch emits one decision event per new judge decision and review override', async () => {
  const root = await fixture();
  const state = await RunState.open(join(root, '.loop/runs'), 'judged', { name: 'judged' });
  await state.record({ status: 'running', currentPhase: 'review' });
  const controller = new AbortController();
  const events = [];
  let sleeps = 0;
  for await (const event of watchRuns({
    repos: [root],
    signal: controller.signal,
    sleep: async () => {
      sleeps += 1;
      if (sleeps === 1) {
        state.manifest.append({
          phase: 'review',
          role: 'judge',
          round: 2,
          status: 'completed',
          action: 'continue',
          decision: { repeated: true, matches: [{ current: 0, previous: 0, probability: 0.82 }], unmatched: [] },
        });
        state.manifest.append({
          phase: 'review',
          role: 'review-override',
          round: 2,
          status: 'completed',
          reason: 'repeated-blockers',
          findings: [{ issue: 'still missing' }],
        });
        await state.save();
      } else controller.abort();
    },
  }))
    events.push(event);
  await state.release();

  assert.deepEqual(
    events.map(({ type, name, decision }) => ({ type, name, decision })),
    [
      {
        type: 'decision',
        name: 'judged',
        decision: {
          phase: 'review',
          round: 2,
          outcome: 'repeated',
          message: 'judge (round 2): repeated (1/1 blockers matched, min p 0.82) → continue',
        },
      },
      {
        type: 'decision',
        name: 'judged',
        decision: {
          phase: 'review',
          round: 2,
          outcome: 'review-override',
          message: 'review-override (round 2): continuing with 1 unresolved finding (repeated-blockers)',
        },
      },
    ],
  );
});

test('watch --only status suppresses judge decision events', async (t) => {
  const root = await fixture();
  const state = await RunState.open(join(root, '.loop/runs'), 'quiet-judge', { name: 'quiet-judge' });
  await state.record({ status: 'running', currentPhase: 'review' });
  const output = [];
  const errors = [];
  let snapshotWritten;
  const snapshot = new Promise((resolve) => {
    snapshotWritten = resolve;
  });
  const args = parseLoopArgs(['watch', '--only', 'status', '--initial', '--once']);
  // A failed assertion below would otherwise leave the --once watch polling
  // forever and hang the whole test file until its timeout.
  const controller = new AbortController();
  t.after(() => controller.abort());
  const watching = watchCommand(/** @type {any} */ ({ ...args, intervalMs: 20 }), {
    cwd: root,
    signal: controller.signal,
    output: {
      write: (line, callback) => {
        output.push(line);
        snapshotWritten();
        callback?.();
      },
      error: (line) => errors.push(line),
    },
  });
  await snapshot;
  state.manifest.append({
    phase: 'review',
    role: 'judge',
    round: 2,
    status: 'stalled',
    failure: { reason: 'timeout' },
  });
  await state.save();
  // Let several polls see the decision before the status changes.
  await new Promise((resolve) => setTimeout(resolve, 150));
  await state.record({ status: 'stalled', stalled: { phase: 'review', reason: 'judge failed: timeout' } });
  await state.release();

  assert.equal(await watching, 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(
    output.map((line) => JSON.parse(line).type),
    ['snapshot', 'status'],
  );
});

test('watch emits phase-only changes when status stays the same', async () => {
  const root = await fixture();
  const state = await RunState.open(join(root, '.loop/runs'), 'phase-only', { name: 'phase-only' });
  await state.record({ status: 'running', currentPhase: 'implement' });
  const controller = new AbortController();
  const events = [];
  let sleeps = 0;
  for await (const event of watchRuns({
    repos: [root],
    signal: controller.signal,
    sleep: async () => {
      sleeps += 1;
      if (sleeps === 1) await state.record({ status: 'running', currentPhase: 'gate' });
      else controller.abort();
    },
  }))
    events.push(event);
  await state.release();

  assert.deepEqual(
    events.map(({ type, from, to }) => ({ type, from, to })),
    [{ type: 'phase', from: 'implement', to: 'gate' }],
  );
});

test('watch does not emit a phase event for a new start time with the same phase', async () => {
  const root = await fixture();
  const state = await RunState.open(join(root, '.loop/runs'), 'same-phase', { name: 'same-phase' });
  await state.record({ status: 'running', currentPhase: 'gate', phaseStartedAt: '2026-09-28T10:00:00.000Z' });
  const controller = new AbortController();
  const events = [];
  let sleeps = 0;
  for await (const event of watchRuns({
    repos: [root],
    signal: controller.signal,
    sleep: async () => {
      if (++sleeps === 1) await state.enterPhase('gate');
      else controller.abort();
    },
  }))
    events.push(event);
  assert.deepEqual(events, []);
  await state.release();
});

test('watch --only status ignores phase events and --once waits past initial snapshots', async () => {
  const root = await fixture();
  const state = await RunState.open(join(root, '.loop/runs'), 'filtered', { name: 'filtered' });
  await state.record({ status: 'running', currentPhase: 'implement' });
  const output = [];
  let snapshotWritten;
  const snapshot = new Promise((resolve) => {
    snapshotWritten = resolve;
  });
  let settled = false;
  const watching = watchCommand(
    parseLoopArgs(['watch', '--only', 'status', '--initial', '--once', '--interval', '1']),
    {
      cwd: root,
      output: {
        write: (line, callback) => {
          output.push(line);
          snapshotWritten();
          callback?.();
        },
        error: (line) => output.push(line),
      },
    },
  ).finally(() => {
    settled = true;
  });

  await snapshot;
  state.manifest.append({ phase: 'gate', kind: 'gate', status: 'completed' });
  await state.record({ status: 'running', currentPhase: 'gate' });
  // Hold the phase-only change across at least one 1s poll before completing.
  await new Promise((resolve) => setTimeout(resolve, 2200));
  assert.deepEqual(
    output.map((line) => JSON.parse(line).type),
    ['snapshot'],
  );
  assert.equal(settled, false);

  await state.record({ status: 'completed', currentPhase: 'gate' });
  await state.release();
  const result = await watching;

  assert.equal(result, 0);
  assert.deepEqual(
    output.map((line) => JSON.parse(line).type),
    ['snapshot', 'status'],
  );
  assert.equal(JSON.parse(output[1]).to, 'completed');
});

test('watch recovers after a transient unreadable run manifest', async () => {
  const root = await fixture();
  const state = await RunState.open(join(root, '.loop/runs'), 'recover', { name: 'recover' });
  await state.record({ status: 'running', currentPhase: 'implement' });
  const manifestPath = join(state.dir, 'manifest.json');
  const manifest = await readFile(manifestPath, 'utf8');
  const controller = new AbortController();
  const events = [];
  const warnings = [];
  let sleeps = 0;
  for await (const event of watchRuns({
    repos: [root],
    initial: true,
    signal: controller.signal,
    warn: (message) => warnings.push(message),
    sleep: async () => {
      sleeps += 1;
      if (sleeps === 1) await writeFile(manifestPath, '{ invalid json');
      else if (sleeps === 2) await writeFile(manifestPath, manifest);
      else controller.abort();
    },
  }))
    events.push(event);
  await state.release();

  assert.deepEqual(
    events.map(({ type }) => type),
    ['snapshot'],
  );
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /could not read runs/);
});

test('watch keeps a persisted running run active while its command child lives', async () => {
  const root = await fixture();
  const state = await RunState.open(join(root, '.loop/runs'), 'child-active', { name: 'child-active' });
  await state.record({ status: 'running', currentPhase: 'implement' });
  await state.release();
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  await writeFile(
    join(state.dir, 'active-command.json'),
    `${JSON.stringify({ pid: child.pid, processGroupId: child.pid })}\n`,
  );
  const controller = new AbortController();
  const events = [];

  try {
    for await (const event of watchRuns({
      repos: [root],
      initial: true,
      signal: controller.signal,
      sleep: async () => controller.abort(),
    }))
      events.push(event);
  } finally {
    child.kill('SIGKILL');
  }

  assert.equal(events[0].status, 'running');
  assert.notEqual(events[0].status, 'interrupted');
});

test('watch omits stale stalled details after a stalled run resumes', async () => {
  const root = await fixture();
  const runsDir = join(root, '.loop/runs');
  const state = await RunState.open(runsDir, 'resumed', { name: 'resumed' });
  await state.record({
    status: 'stalled',
    currentPhase: 'review',
    stalled: { phase: 'review', reason: 'round cap reached' },
  });
  await state.release();
  const controller = new AbortController();
  const events = [];
  let sleeps = 0;
  for await (const event of watchRuns({
    repos: [root],
    initial: true,
    signal: controller.signal,
    sleep: async () => {
      sleeps += 1;
      if (sleeps === 1) {
        const resumed = await RunState.open(runsDir, 'resumed', { name: 'resumed' }, { resume: true });
        await resumed.record({ status: 'running', currentPhase: 'address' });
      } else {
        controller.abort();
      }
    },
  }))
    events.push(event);

  assert.equal(events[0].status, 'stalled');
  assert.deepEqual(events[0].stalled, { phase: 'review', reason: 'round cap reached' });
  assert.equal(events[1].status, 'running');
  assert.equal(Object.hasOwn(events[1], 'stalled'), false);
});

test('watch detects a persisted running state with no live lock as interrupted', async () => {
  const root = await fixture();
  const state = await RunState.open(join(root, '.loop/runs'), 'interrupted', { name: 'interrupted' });
  await state.record({ status: 'running', currentPhase: 'implement' });
  await state.release();

  assert.equal((await getRun('interrupted', { cwd: root })).summary.status, 'interrupted');
  assert.equal((await listRuns({ cwd: root }))[0].status, 'interrupted');
  const controller = new AbortController();
  const events = [];
  for await (const event of watchRuns({
    repos: [root],
    initial: true,
    signal: controller.signal,
    sleep: async () => controller.abort(),
  }))
    events.push(event);
  assert.equal(events[0].type, 'snapshot');
  assert.equal(events[0].status, 'interrupted');
  assert.equal((await cancelRun('interrupted', { cwd: root })).status, 'cancelled');
});

test('watch timeout emits one NDJSON timeout event and returns exit code 2', async () => {
  const root = await fixture();
  const output = [];
  const result = await watchCommand(parseLoopArgs(['watch', '--timeout', '0.01s']), {
    cwd: root,
    output: {
      write: (line, callback) => {
        output.push(line);
        callback?.();
      },
      error: (line) => output.push(line),
    },
  });
  assert.equal(result, 2);
  assert.equal(JSON.parse(output[0]).type, 'timeout');
});

test('watch compact timeout emits one line and returns exit code 2', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = [];
  const result = await watchCommand(parseLoopArgs(['watch', '--format', 'compact', '--timeout', '0.01s']), {
    cwd: root,
    output: { write: (line) => output.push(line) },
  });
  assert.equal(result, 2);
  assert.equal(output.length, 1);
  assert.match(output[0], /^\d{2}:\d{2}:\d{2} timeout  idle \d+(?:\.\d+)?[sm]\n$/);
});

test('watch compact honors the run filter and waits for a status change after its snapshot', async (t) => {
  const root = await fixture();
  await completedRun(root, 'ignored');
  const state = await RunState.open(join(root, '.loop/runs'), 'filtered', { name: 'filtered' });
  await state.record({ status: 'running', currentPhase: 'implement' });
  const args = parseLoopArgs([
    'watch',
    'filtered',
    '--format',
    'compact',
    '--initial',
    '--once',
    '--only',
    'status',
    '--interval',
    '1',
    '--timeout',
    '10s',
  ]);
  // Keep the parser check above, but shorten the poll delay so the status change is observed without a full second wait.
  args.intervalMs = 10;
  const output = [];
  const controller = new AbortController();
  t.after(async () => {
    controller.abort();
    await state.release();
    await rm(root, { recursive: true, force: true });
  });
  let snapshotWritten;
  const snapshot = new Promise((resolve) => {
    snapshotWritten = resolve;
  });
  const watching = watchCommand(args, {
    cwd: root,
    signal: controller.signal,
    output: {
      write: (line) => {
        output.push(line);
        snapshotWritten(undefined);
      },
    },
  });
  await Promise.race([snapshot, watching.then((code) => assert.fail('Watch exited before its snapshot: ' + code))]);
  assert.match(output[0], /^\d{2}:\d{2}:\d{2} filtered  snapshot  implement  running\n$/);
  await state.record({ status: 'completed', currentPhase: 'gate' });
  await state.release();
  assert.equal(await watching, 0);
  assert.equal(output.length, 2);
  assert.match(output[1], /^\d{2}:\d{2}:\d{2} filtered  gate  running → completed\n$/);
});

test('watch explicit json and the default use the same event serialization', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  await completedRun(root, 'existing');
  async function snapshot(options) {
    const controller = new AbortController();
    const output = [];
    assert.equal(
      await watchCommand(parseLoopArgs(['watch', '--initial', ...options]), {
        cwd: root,
        signal: controller.signal,
        output: {
          write: (line) => {
            output.push(line);
            controller.abort();
          },
        },
      }),
      0,
    );
    assert.equal(output.length, 1);
    assert.equal(JSON.parse(output[0]).type, 'snapshot');
    return output[0].replace(/"at":"[^"]+"/, '"at":"<timestamp>"');
  }
  assert.equal(await snapshot(['--format', 'json']), await snapshot([]));
});

test('watch reports appeared and removed runs independently across repositories', async () => {
  const first = await fixture();
  const second = await fixture();
  const controller = new AbortController();
  let sleeps = 0;
  const events = [];
  for await (const event of watchRuns({
    repos: [first, second],
    names: ['same-name'],
    signal: controller.signal,
    intervalMs: 1,
    sleep: async () => {
      sleeps += 1;
      if (sleeps === 1) {
        for (const root of [first, second]) {
          const state = await RunState.open(join(root, '.loop/runs'), 'same-name', { name: 'same-name' });
          await state.record({ status: 'running' });
          await state.release();
        }
      } else if (sleeps === 2) {
        await rm(join(first, '.loop/runs/same-name'), { recursive: true });
      } else controller.abort();
    },
  }))
    events.push(event);

  assert.deepEqual(
    events.map(({ type, repo, name }) => ({ type, repo: resolve(repo), name })),
    [
      { type: 'appeared', repo: first, name: 'same-name' },
      { type: 'appeared', repo: second, name: 'same-name' },
      { type: 'removed', repo: first, name: 'same-name' },
    ],
  );
});

test('watch --once exits after the first appeared event', async () => {
  const root = await fixture();
  await completedRun(root, 'existing');
  const args = parseLoopArgs(['watch', '--initial', '--once', '--interval', '1', '--timeout', '30s']);
  // Keep the parser check above, but shorten the poll delay so the new run is observed without a full second wait.
  args.intervalMs = 10;
  const output = [];
  let snapshotWritten;
  const initialSnapshot = new Promise((resolve) => {
    snapshotWritten = resolve;
  });
  const watching = watchCommand(args, {
    cwd: root,
    output: {
      write: (line, callback) => {
        output.push(line);
        if (JSON.parse(line).type === 'snapshot') snapshotWritten(undefined);
        callback?.();
      },
      error: (line) => output.push(line),
    },
  });
  // The initial snapshot shows that the watcher has taken its baseline.
  await Promise.race([
    initialSnapshot,
    watching.then((code) => assert.fail(`Watch exited before its snapshot (${code})`)),
  ]);
  const state = await RunState.open(join(root, '.loop/runs'), 'new-run', { name: 'new-run' });
  await state.record({ status: 'running' });
  await state.release();
  assert.equal(await watching, 0);
  assert.deepEqual(
    output.map((line) => JSON.parse(line).type),
    ['snapshot', 'appeared'],
  );
});

test('clean preserves reused manual and legacy worktrees even with --force', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, worktreeCreated] of /** @type {const} */ ([
    ['manual', false],
    ['legacy', undefined],
  ])) {
    const worktree = join(root, name);
    await git(root, 'worktree', 'add', '-b', `feat/${name}`, worktree, 'master');
    await writeFile(join(worktree, '.env'), 'keep');
    await ageRun(await completedRun(root, name, { worktree, worktreeCreated }));
  }
  const result = await cleanRuns({ cwd: root, yes: true, force: true });
  assert.deepEqual(result.removed, ['legacy', 'manual']);
  for (const name of result.removed) assert.equal(await readFile(join(root, name, '.env'), 'utf8'), 'keep');
});

test('clean keeps its owned worktree while a second run on the branch is retained', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { worktree, branch } = await completedTree(root, 'owner');
  const shared = await completedRun(root, 'shared', { worktree, branch, worktreeCreated: false });
  const first = await cleanRuns({ cwd: root, yes: true, force: true });
  assert.deepEqual(first.removed, []);
  assert.equal(first.details[0].worktree, 'retained');
  await readFile(join(worktree, 'README.md'));
  await ageRun(shared);
  const second = await cleanRuns({ cwd: root, yes: true });
  assert.deepEqual(second.removed, ['owner', 'shared']);
  await assert.rejects(readFile(join(worktree, 'README.md')), { code: 'ENOENT' });
});

test('portable cancellation stops a live command before releasing the run lock', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const runsDir = join(root, '.loop', 'runs');
  const state = await RunState.open(runsDir, 'portable-cancel', {});
  await state.record({ status: 'running' });
  const command = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => {
    if (processIsAlive(command.pid)) command.kill();
  });
  await writeFile(join(state.dir, 'active-command.json'), JSON.stringify({ pid: command.pid }));
  const result = await cancelRun('portable-cancel', { cwd: root });
  assert.equal(result.status, 'cancelled');
  assert.equal(result.lock.present, false);
  assert.equal(processIsAlive(command.pid), false);
});

test('both run-reading APIs distinguish running from interrupted', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = await RunState.open(join(root, '.loop', 'runs'), 'shared-status', {});
  await state.record({ status: 'running' });
  for (const status of ['running', 'interrupted']) {
    assert.equal((await getRun('shared-status', { cwd: root })).summary.status, status);
    assert.equal((await getRunStatus(dirname(state.dir), 'shared-status')).status, status);
    assert.equal((await listRunStatuses(dirname(state.dir)))[0].status, status);
    await state.release();
  }
});

test('doctor checks the selected publish backend and skips pipelines without publishing', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const skipped = await doctor({ cwd: root });
  assert.equal(skipped.ok, true);
  assert.match(skipped.checks.find(({ name }) => name === 'publish').detail, /skipped/);
  const configPath = join(root, 'loop.config.mjs');
  await writeFile(
    configPath,
    `export default {
    remote: 'forge', phases: ['publish'],
    publish: { backend: {
      precheck({ remote, base }) {
        if (remote !== 'forge' || base !== 'master') throw new Error('unexpected precheck arguments');
      },
      view() {}, create() {}, update() {},
    } },
  };`,
  );
  const checked = await doctor({ cwd: root });
  assert.equal(checked.ok, true);
  assert.match(checked.checks.find(({ name }) => name === 'publish').detail, /precheck passed/);
});

test(
  'hermetic timeout, cancel and stale-lock recovery remove containers after the client exits',
  {
    skip: process.platform === 'win32',
  },
  async (t) => {
    const root = await fixture();
    t.after(() => rm(root, { recursive: true, force: true }));
    const runtime = join(root, 'fake-runtime');
    const runtimeScript = `#!/bin/sh
set -eu
storage=${JSON.stringify(root)}
case "$1" in
  run)
    shift 5
    : > "$storage/$1"
    exec sleep 30
    ;;
  rm)
    test ! -f "$storage/block-removal" && rm -f "$storage/$3"
    ;;
  ps)
    name=${'${4#name=}'}
    if test -f "$storage/$name"; then printf '%s\\n' "$name"; fi
    ;;
esac
`;
    await writeFile(runtime, runtimeScript, { mode: 0o755 });
    await writeFile(
      join(root, 'loop.config.mjs'),
      `export default {
    phases: ['gate'], gate: [{ argv: ['node', '-e', 'process.exit(0)'] }], hermetic: { runtime: ${JSON.stringify(runtime)} },
  };`,
    );
    const { hermeticInvocation, runPhaseCommand } = await import('../src/hermetic.mjs');
    const runsDir = join(root, '.loop', 'runs');

    for (const scenario of ['timeout', 'recovery', 'cancel']) {
      const state = await RunState.open(runsDir, scenario, {}, { lock: scenario === 'timeout' });
      await state.record({ status: 'running' });
      const execution = hermeticInvocation({
        settings: { runtime, image: 'fixture', networks: [], env: [], secrets: [] },
        command: 'true',
        args: [],
        cwd: root,
      });
      const { container } = execution;
      const activeProcessPath = join(state.dir, 'active-command.json');
      const marker = join(root, container.name);
      if (scenario === 'timeout') {
        const expectedTimeout = assert.rejects(runPhaseCommand(execution, { timeoutMs: 500, activeProcessPath }), {
          code: 'ETIMEDOUT',
        });
        await waitForFile(marker);
        assert.deepEqual(JSON.parse(await readFile(activeProcessPath, 'utf8')).container, container);
        await expectedTimeout;
        await state.release();
      } else {
        await mkdir(join(state.dir, 'lock'));
        await writeFile(join(state.dir, 'lock', 'owner-99999999-cafe'), '{"pid":99999999}');
        await writeFile(activeProcessPath, JSON.stringify({ container }));
        await writeFile(marker, 'the container outlived its client');
        const block = join(root, 'block-removal');
        await writeFile(block, '');
        const recover = () => RunState.open(runsDir, scenario, {}, { resume: true, runtimes: new Set([runtime]) });
        await assert.rejects(cancelRun(scenario, { cwd: root }), /Could not confirm removal/);
        if (scenario === 'recovery') {
          // Recovery takes ownership of the lock. Simulate a failed recovery
          // process exiting so this process can retry against the same evidence.
          await assert.rejects(recover(), /Could not confirm removal/);
          const lockDir = join(state.dir, 'lock');
          assert.equal((await readdir(lockDir)).length, 1);
          await rm(lockDir, { recursive: true });
          await mkdir(lockDir);
          await writeFile(join(lockDir, 'owner-99999999-cafe'), '{"pid":99999999}');
        }
        await readFile(activeProcessPath);
        await rm(block);
        if (scenario === 'recovery') await (await recover()).release();
        else assert.equal((await cancelRun(scenario, { cwd: root })).status, 'cancelled');
      }
      await assert.rejects(readFile(marker), { code: 'ENOENT' });
      await assert.rejects(readFile(activeProcessPath), { code: 'ENOENT' });
    }
  },
);
