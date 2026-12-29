import fsPromises, { mkdtemp, realpath, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import childProcess, { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getAggregateMetrics,
  getRun,
  getRunStatus,
  listRuns,
  listRunStatuses,
  replayRun,
  watchRuns,
} from '../src/run-read.mjs';
import { runCommand } from '../src/command.mjs';
import { cancelRun, signalTarget, waitForProcessesToStop } from '../src/run-control.mjs';
import { cleanRuns } from '../src/run-clean.mjs';
import { doctor } from '../src/operational-setup.mjs';
import { processIdentity } from '../src/process-identity.mjs';
import { isProcessAlive } from '../src/run-lock.mjs';
import { RunState } from '../src/state.mjs';

const exec = promisify(execFile);

async function git(cwd, ...args) {
  return (await exec('git', args, { cwd })).stdout.trim();
}

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'loop-run-read-')));
  t.after(() => rm(root, { recursive: true, force: true }));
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

/**
 * @param {string} root
 * @param {string} name
 * @param {{worktree?: string, branch?: string, worktreeCreated?: boolean, status?: string, prUrl?: string, phases?: Array<any>}} [options]
 */
async function createRun(root, name, options = {}) {
  const {
    worktree = root,
    branch = `feat/${name}`,
    worktreeCreated,
    status = 'completed',
    prUrl = `https://github.com/example/project/pull/${name}`,
    phases = [],
  } = options;

  const state = await RunState.open(join(root, '.loop/runs'), name, {
    name,
    branch,
    worktree,
    worktreeCreated,
  });

  for (const phase of phases) {
    state.manifest.append(phase);
  }

  await state.record({ status, prUrl });
  await state.release();
  return state;
}

test('run read APIs expose saved status, lists, and metrics', async (t) => {
  const root = await fixture(t);
  const runsDir = join(root, '.loop/runs');
  assert.deepEqual(await listRunStatuses(runsDir), []);
  const run = await createRun(root, 'example', {
    phases: [{ phase: 'gate', status: 'completed', durationMs: 25 }],
  });
  const status = await getRunStatus(runsDir, 'example');
  assert.equal(status.runId, run.data.runId);
  assert.equal(status.status, 'completed');
  assert.equal(status.branch, 'feat/example');
  assert.equal(status.metrics.total.durationMs, 25);
  assert.deepEqual(
    (await listRuns({ cwd: root })).map(({ name }) => name),
    ['example'],
  );
  const [listed] = await listRunStatuses(runsDir, { includeMetrics: true });
  assert.equal(listed.metrics.total.durationMs, 25);
  assert.equal((await getAggregateMetrics(runsDir)).runs, 1);
});

test('watch reports network loss and restoration transitions without duplicates', async (t) => {
  const root = await fixture(t);
  const runsDir = join(root, '.loop/runs');
  const state = await RunState.open(runsDir, 'networked', { name: 'networked' });
  const l1 = new Date(2026, 0, 1, 9, 0).getTime();
  const l2 = new Date(2026, 0, 1, 9, 5).getTime();
  const l3 = new Date(2026, 0, 1, 9, 10).getTime();
  const r1 = new Date(2026, 0, 1, 9, 15).getTime();
  const r2 = new Date(2026, 0, 1, 9, 20).getTime();
  const r3 = new Date(2026, 0, 1, 9, 25).getTime();
  const network = (lostAt, phase, source, detail, restoredAt) => ({ lostAt, phase, source, detail, restoredAt });
  const updates = [
    network(l2, 'gate', 'npm', 'second loss', null),
    network(l2, 'review', 'npm', 'third loss', null),
    network(l2, 'review', 'npm', 'unchanged detail', null),
    network(l2, 'review', 'npm', 'fifth detail', r1),
    network(l2, 'review', 'npm', 'changed detail only', r1),
    network(l3, 'review', 'npm', 'seventh detail', r1),
    network(l3, 'review', 'npm', 'eighth detail', null),
    network(l3, 'review', 'codex', 'ninth detail', r2),
    network(l3, 'review', 'codex', 'tenth detail', r3),
  ];
  await state.record({
    status: 'stalled',
    currentPhase: 'implement',
    network: network(l1, 'gate', 'npm', 'first loss', null),
  });
  const controller = new AbortController();
  const events = [];
  let sleeps = 0;
  for await (const event of watchRuns({
    repos: [root],
    initial: true,
    signal: controller.signal,
    sleep: async () => {
      sleeps += 1;
      if (sleeps <= updates.length) {
        await state.record({ status: 'stalled', currentPhase: 'implement', network: updates[sleeps - 1] });
      } else {
        controller.abort();
      }
    },
  })) {
    events.push(event);
  }
  await state.release();
  assert.deepEqual(
    events.map(({ type }) => type),
    [
      'snapshot',
      'network-lost',
      'network-lost',
      'network-restored',
      'network-lost',
      'network-restored',
      'network-lost',
      'network-restored',
      'network-restored',
    ],
  );
  assert.deepEqual(events[1].network, updates[0]);
  assert.deepEqual(events[3].network, updates[3]);
});

test('doctor checks the executable of a distinct evidence engine', async (t) => {
  const root = await fixture(t);
  await writeFile(
    join(root, 'loop.config.mjs'),
    `
    export default {
      phases: ['gate', 'review', 'evidence'],
      gate: [{ argv: ['node', '--version'] }],
      evidence: { scenarios: { smoke: { description: 'Smoke test', command: 'node --version' } } },
      engines: { default: 'fixture', evidence: 'missing' },
      adapters: {
        fixture: { command: () => ({ command: process.execPath, args: [] }) },
        missing: { command: () => ({ command: 'aloop-missing-evidence-test-executable', args: [] }) },
      },
    };
  `,
  );
  const result = await doctor({ cwd: root });
  assert.equal(result.checks.find(({ name }) => name === 'config')?.ok, true, JSON.stringify(result.checks));
  assert.equal(result.checks.find(({ name }) => name === 'engine fixture')?.ok, true);
  assert.equal(result.checks.find(({ name }) => name === 'engine missing')?.ok, false);
});

test(
  'process identity is stable for the current process',
  { skip: !['linux', 'darwin', 'win32'].includes(process.platform) },
  () => {
    const current = processIdentity(process.pid);
    assert.ok(current);
    if (process.platform === 'darwin') assert.match(current, /^darwin-start:\d+:\d{1,6}$/);
    assert.equal(processIdentity(process.pid), current);
    assert.equal(processIdentity(-1), null);
  },
);

test('a failed identity probe keeps a live lock owner alive but never targets it for signals', () => {
  const failedProbe = () => null;
  // Lock checks: a timed-out probe must not let another run take a live run's lock.
  assert.equal(isProcessAlive(process.pid, 'win32:1', { probe: failedProbe, probeFailureMeansAlive: true }), true);
  // Signal checks: an unverified PID may have been reused, so it is not alive.
  assert.equal(isProcessAlive(process.pid, 'win32:1', { probe: failedProbe }), false);
  assert.equal(isProcessAlive(process.pid, 'win32:1', { probe: () => 'win32:2', probeFailureMeansAlive: true }), false);
  assert.equal(isProcessAlive(process.pid, 'win32:1', { probe: () => 'win32:1' }), true);
});

test('a failed identity probe for an exited lock owner reports it dead', async () => {
  const child = spawn(process.execPath, ['-e', '']);
  await once(child, 'exit');
  assert.equal(isProcessAlive(child.pid, 'win32:1', { probe: () => null, probeFailureMeansAlive: true }), false);
});

test('Darwin process identities distinguish starts in the same second', (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const info = Buffer.alloc(136);
  const probe = t.mock.method(childProcess, 'execFileSync', (file, args) => {
    assert.equal(file, '/usr/bin/osascript');
    assert.equal(args.at(-1), String(process.pid));
    return info.toString('base64');
  });
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
  syncBuiltinESMExports();
  try {
    info.writeBigUInt64LE(1_800_000_000n, 120);
    info.writeBigUInt64LE(123_456n, 128);
    assert.equal(processIdentity(process.pid), 'darwin-start:1800000000:123456');
    info.writeBigUInt64LE(123_457n, 128);
    assert.equal(processIdentity(process.pid), 'darwin-start:1800000000:123457');
    info.writeBigUInt64LE(1_000_000n, 128);
    assert.equal(processIdentity(process.pid), null);
  } finally {
    Object.defineProperty(process, 'platform', platform);
    probe.mock.restore();
    syncBuiltinESMExports();
  }
});

test('an unreadable child identity blocks resume and cancellation while the child lives', async (t) => {
  const root = await fixture(t);
  const run = await createRun(root, 'unverified-child', { status: 'running' });
  const activeProcessPath = join(run.dir, 'active-command.json');
  const args = ['-e', 'setInterval(() => {}, 1000)'];
  const child = spawn(process.execPath, args, { detached: process.platform !== 'win32' });
  const command = runCommand(process.execPath, args, {
    activeProcessPath,
    spawnImpl: () => child,
    readProcessIdentity: () => null,
  });
  try {
    const record = JSON.parse(await readFile(activeProcessPath, 'utf8'));
    assert.equal(record.pid, child.pid);
    assert.equal(record.processIdentity, null);
    await assert.rejects(RunState.acquireLock(run.dir, run.data.runId), /still has an active command/);
    const signal = t.mock.fn();
    await assert.rejects(cancelRun('unverified-child', { cwd: root, signal }), /without a verified process identity/);
    assert.equal(signal.mock.callCount(), 0);
    assert.equal((await getRunStatus(join(root, '.loop/runs'), 'unverified-child')).status, 'running');
  } finally {
    child.kill();
    await assert.rejects(command, { signal: 'SIGTERM' });
  }
  const token = await RunState.acquireLock(run.dir, run.data.runId);
  await RunState.releaseLock(run.dir, token);
});

test(
  'POSIX group signaling rechecks the leader identity before TERM and KILL',
  { skip: process.platform === 'win32' },
  (t) => {
    const pid = process.ppid;
    const kill = t.mock.method(process, 'kill', () => true);
    const target = { pid, processGroupId: pid, processIdentity: 'stale-identity' };
    assert.equal(signalTarget(target, 'SIGTERM'), false);
    assert.equal(signalTarget(target, 'SIGKILL'), false);
    assert.equal(kill.mock.callCount(), 0);
    target.processIdentity = processIdentity(pid);
    assert.ok(target.processIdentity);
    assert.equal(signalTarget(target, 'SIGTERM'), true);
    assert.deepEqual(kill.mock.calls[0].arguments, [-pid, 'SIGTERM']);
  },
);

test('an unavailable own process identity warns once, writes an unverified lock, blocks competing runs, and refuses cancel signals', async (t) => {
  const root = await fixture(t);
  const run = await createRun(root, 'unverified-lock', { status: 'running' });
  const other = await createRun(root, 'unverified-lock-2', { status: 'running' });
  const warnings = [];
  const options = { readProcessIdentity: () => null, warn: (message) => warnings.push(message) };
  const token = await RunState.acquireLock(run.dir, run.data.runId, undefined, options);
  assert.equal(token.processIdentity, null);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /unverified run lock/i);
  await assert.rejects(RunState.acquireLock(run.dir, run.data.runId, undefined, options), /Run already active/);
  const otherToken = await RunState.acquireLock(other.dir, other.data.runId, undefined, options);
  assert.equal(otherToken.processIdentity, null);
  assert.equal(warnings.length, 1, 'warning should be emitted only once');
  await RunState.releaseLock(other.dir, otherToken);
  await RunState.releaseLock(run.dir, token);
  await assert.rejects(readFile(join(run.dir, 'lock')), { code: 'ENOENT' });

  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  t.after(() => child.kill());
  const childToken = await RunState.acquireLock(run.dir, run.data.runId, undefined, options);
  const owner = { ...childToken, pid: child.pid, processIdentity: null };
  await rm(join(run.dir, 'lock', `owner-${childToken.pid}-${childToken.token}`));
  await writeFile(join(run.dir, 'lock', `owner-${owner.pid}-${owner.token}`), JSON.stringify(owner));
  const signal = t.mock.fn();
  await assert.rejects(cancelRun('unverified-lock', { cwd: root, signal }), /without a verified process identity/);
  assert.equal(signal.mock.callCount(), 0);
  await readFile(join(run.dir, 'lock', `owner-${owner.pid}-${owner.token}`));
});

test('waitForProcessesToStop probes once up front and once at deadline for exits, hangs, and reused PIDs', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const runWithMockedClock = async (promise, stepMs = 5) => {
    let settled = false;
    promise.finally(() => {
      settled = true;
    });
    for (let i = 0; i < 20 && !settled; i += 1) {
      await Promise.resolve();
      await Promise.resolve();
      if (settled) break;
      t.mock.timers.tick(stepMs);
    }
    assert.equal(settled, true, 'waitForProcessesToStop should settle under mocked timers');
    return promise;
  };
  const target = { pid: 999_999_01, processIdentity: 'linux:boot:1' };

  // Process exits during wait: 1 initial probe, no probe on poll.
  let exitProbes = 0;
  let exitChecks = 0;
  const exited = await runWithMockedClock(
    waitForProcessesToStop([target], 200, {
      pollMs: 5,
      probe: () => {
        exitProbes += 1;
        return target.processIdentity;
      },
      exists: () => {
        exitChecks += 1;
        return exitChecks < 3;
      },
    }),
  );
  assert.equal(exited, true);
  assert.equal(exitProbes, 1);
  assert.equal(exitChecks, 3);

  // Process ignores SIGTERM: 1 initial probe + 1 final probe at deadline.
  t.mock.timers.setTime(0);
  let hangProbes = 0;
  let hangChecks = 0;
  const hung = await runWithMockedClock(
    waitForProcessesToStop([target], 30, {
      pollMs: 5,
      probe: () => {
        hangProbes += 1;
        return target.processIdentity;
      },
      exists: () => {
        hangChecks += 1;
        return true;
      },
    }),
  );
  assert.equal(hung, false);
  assert.equal(hangProbes, 2);
  assert.equal(hangChecks, 6);

  // PID is reused during wait: final identity probe detects mismatch and reports stopped.
  t.mock.timers.setTime(0);
  let reuseProbes = 0;
  let reuseChecks = 0;
  const reused = await runWithMockedClock(
    waitForProcessesToStop([target], 30, {
      pollMs: 5,
      probe: () => {
        reuseProbes += 1;
        return reuseProbes === 1 ? target.processIdentity : 'linux:boot:2';
      },
      exists: () => {
        reuseChecks += 1;
        return true;
      },
    }),
  );
  assert.equal(reused, true);
  assert.equal(reuseProbes, 2);
  assert.equal(reuseChecks, 6);
});

test('listRuns reads runs concurrently and preserves updatedAt-desc then slug order', async (t) => {
  const root = await fixture(t);
  const runsDir = join(root, '.loop/runs');
  const entries = [
    ['charlie', '2026-12-20T00:00:00.000Z'],
    ['alpha', '2026-12-22T00:00:00.000Z'],
    ['delta', '2026-12-21T00:00:00.000Z'],
    ['bravo', '2026-12-22T00:00:00.000Z'],
    ['echo', '2026-12-23T00:00:00.000Z'],
    ['foxtrot', '2026-12-19T00:00:00.000Z'],
  ];
  for (const [name, updatedAt] of entries) {
    const state = await createRun(root, name);
    const saved = JSON.parse(await readFile(state.path, 'utf8'));
    saved.updatedAt = updatedAt;
    await writeFile(state.path, JSON.stringify(saved, null, 2));
  }

  let active = 0;
  let maxActive = 0;
  let released = false;
  const waiters = [];
  const releaseAll = () => {
    if (released) return;
    released = true;
    clearTimeout(fallback);
    for (const resolve of waiters.splice(0)) resolve();
  };
  const fallback = setTimeout(releaseAll, 1000);
  fallback.unref?.();
  const originalReadFile = fsPromises.readFile;
  const readSpy = t.mock.method(fsPromises, 'readFile', async (path, ...rest) => {
    const isRunState = typeof path === 'string' && path.startsWith(runsDir) && path.endsWith('state.json');
    if (!isRunState) return originalReadFile(path, ...rest);
    active += 1;
    maxActive = Math.max(maxActive, active);
    try {
      if (!released) {
        await new Promise((resolve) => {
          waiters.push(resolve);
          if (waiters.length === 4) setImmediate(releaseAll);
        });
      }
      return await originalReadFile(path, ...rest);
    } finally {
      active -= 1;
    }
  });
  syncBuiltinESMExports();
  let statuses;
  try {
    statuses = await listRunStatuses(runsDir);
  } finally {
    releaseAll();
    readSpy.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(maxActive, 4);
  assert.deepEqual(
    statuses.map(({ name }) => name),
    ['echo', 'alpha', 'bravo', 'delta', 'charlie', 'foxtrot'],
  );

  const listed = await listRuns({ cwd: root });
  assert.deepEqual(
    listed.map(({ name }) => name),
    ['echo', 'alpha', 'bravo', 'delta', 'charlie', 'foxtrot'],
  );
});

test('cancel skips both a stale runner and a stale active-command PID', async (t) => {
  const root = await fixture(t);
  const run = await createRun(root, 'stale', { status: 'running' });
  const token = await RunState.acquireLock(run.dir, run.data.runId);
  const stale = { ...token, pid: process.ppid, processIdentity: 'stale-identity' };
  await rm(join(run.dir, 'lock', `owner-${token.pid}-${token.token}`));
  await writeFile(join(run.dir, 'lock', `owner-${stale.pid}-${stale.token}`), JSON.stringify(stale));
  await writeFile(join(run.dir, 'active-command.json'), JSON.stringify(stale));
  assert.equal((await getRunStatus(join(root, '.loop/runs'), 'stale')).status, 'interrupted');
  const signal = t.mock.fn();
  const result = await cancelRun('stale', { cwd: root, signal });
  assert.equal(result.status, 'cancelled');
  assert.equal(result.killedPid, null);
  assert.equal(signal.mock.callCount(), 0);
});

test('clean skips a run locked or resumed after candidate listing', async (t) => {
  const root = await fixture(t);
  const locked = await createRun(root, 'locked');
  const resumed = await createRun(root, 'resumed');
  const eligible = await createRun(root, 'eligible');
  const acquire = RunState.acquireLock;
  const competitor = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
  const exited = once(competitor, 'close');
  t.after(async () => {
    competitor.stdin.end();
    await exited;
  });
  await once(competitor, 'spawn');
  // Take the lock only after the listing, so the completed run is a candidate.
  let competingToken;
  t.after(async () => {
    if (competingToken) await RunState.releaseLock(locked.dir, competingToken);
  });
  t.mock.method(RunState, 'acquireLock', async (dir, runId, runtimes, options) => {
    if (dir === locked.dir) {
      const token = await acquire(dir, runId);
      competingToken = { ...token, pid: competitor.pid, processIdentity: processIdentity(competitor.pid) };
      assert.ok(competingToken.processIdentity);
      await rm(join(dir, 'lock', `owner-${token.pid}-${token.token}`));
      await writeFile(join(dir, 'lock', `owner-${competingToken.pid}-${token.token}`), JSON.stringify(competingToken));
    }
    if (dir === resumed.dir) await resumed.record({ status: 'stalled' });
    return acquire(dir, runId, runtimes, options);
  });
  const result = await cleanRuns({ cwd: root, olderThanDays: 0, yes: true });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.removed, ['eligible']);
  assert.equal(result.details.find(({ name }) => name === 'locked')?.worktree, 'skipped (locked)');
  assert.equal(result.details.find(({ name }) => name === 'resumed')?.worktree, 'skipped (changed)');
  await readFile(locked.path);
  await readFile(resumed.path);
  await assert.rejects(readFile(eligible.path), { code: 'ENOENT' });
});

test('replay reports a missing snapshot without blaming the base SHA', async (t) => {
  const root = await fixture(t);
  const run = await createRun(root, 'no-snapshot', {
    phases: [{ phase: 'gate', kind: 'gate', role: 'gate', status: 'completed' }],
  });

  const result = await replayRun('no-snapshot', { cwd: root });
  assert.deepEqual(result, {
    name: 'no-snapshot',
    runId: run.data.runId,
    dryRun: true,
    baseSha: { value: null, available: false },
    worktree: { path: root, available: true },
    config: null,
    timeline: [
      {
        phase: 'gate',
        kind: 'gate',
        role: 'gate',
        round: null,
        status: 'completed',
        inputSha: null,
        outputSha: null,
        verdict: null,
        gateReceipts: [],
        prompt: null,
      },
    ],
    divergences: [{ type: 'snapshot', message: 'snapshot.json is missing' }],
  });
});

test('replay reports snapshot and per-phase config hash divergences', async (t) => {
  const root = await fixture(t);
  const baseSha = await git(root, 'rev-parse', 'HEAD');
  const snapshotConfigHash = 'f'.repeat(64);
  const resolvedConfig = { promptDir: '.loop/prompts' };
  const run = await RunState.open(join(root, '.loop/runs'), 'config-drift', {
    name: 'config-drift',
    worktree: root,
  });
  run.manifest.append({
    phase: 'implement',
    kind: 'agent',
    role: 'agent',
    status: 'completed',
    configHash: 'e'.repeat(64),
  });
  run.manifest.append({
    phase: 'gate',
    kind: 'gate',
    role: 'gate',
    status: 'completed',
    configHash: snapshotConfigHash,
  });
  await run.saveSnapshot({
    baseSha,
    configHash: snapshotConfigHash,
    resolvedConfig,
    worktree: root,
  });
  await run.record({ status: 'completed' });
  await run.release();

  const result = await replayRun('config-drift', { cwd: root });
  assert.deepEqual(result, {
    name: 'config-drift',
    runId: run.data.runId,
    dryRun: true,
    baseSha: { value: baseSha, available: true },
    worktree: { path: root, available: true },
    config: { hash: snapshotConfigHash, resolved: resolvedConfig },
    timeline: [
      {
        phase: 'implement',
        kind: 'agent',
        role: 'agent',
        round: null,
        status: 'completed',
        inputSha: null,
        outputSha: null,
        verdict: null,
        gateReceipts: [],
        prompt: null,
      },
      {
        phase: 'gate',
        kind: 'gate',
        role: 'gate',
        round: null,
        status: 'completed',
        inputSha: null,
        outputSha: null,
        verdict: null,
        gateReceipts: [],
        prompt: null,
      },
    ],
    divergences: [
      { type: 'config', message: 'Snapshot resolvedConfig does not match its recorded configHash' },
      { type: 'config', phase: 'implement', message: 'Phase configHash differs from snapshot: implement' },
    ],
  });
});

test('getRun rejects an empty name and reports a missing run in the runs directory', async (t) => {
  const root = await fixture(t);
  const runsDir = join(root, '.loop/runs');
  await assert.rejects(getRun('', { cwd: root }), (error) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, 'A run name is required.');
    return true;
  });
  await assert.rejects(getRun('missing-run', { cwd: root }), (error) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, `Run "missing-run" was not found in ${runsDir}.`);
    return true;
  });
});
