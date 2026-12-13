import { mkdtemp, readFile, realpath, rm, writeFile, mkdir, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { runOperationalCommand } from '../src/run-read.mjs';
import { RunState } from '../src/state.mjs';

// formatClock prints local time, so use local midnight to keep the expected 00:00 independent of TZ.
const LOCAL_MIDNIGHT = new Date(2026, 0, 1, 0, 0).toISOString();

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

async function captureConsoleLog(fn) {
  const logs = [];
  const originalLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  try {
    const result = await fn(logs);
    return { result, logs };
  } finally {
    console.log = originalLog;
  }
}

function assertStatusOutput(logs, name, status, phase, branch) {
  assert.deepEqual(logs, [
    `${name}: ${status}`,
    `phase: ${phase ?? '-'}`,
    'started: -',
    `branch: ${branch ?? '-'}`,
    'duration: 0ms',
    'tokens: ?',
    'cost: ?',
    'reviewer catch rate: ?',
  ]);
}

function assertInspectOutput(logs, name, status, phases, hasReviewVerdict = false) {
  const expected = [`${name}: ${status}`];
  for (const p of phases) {
    // Manifest phase entries don't have durationMs unless explicitly set; printInspection uses ?? '?'
    const dur = p.durationMs !== undefined ? `${p.durationMs}ms` : '?ms';
    expected.push(`  ${p.phase}  ${p.status}  ${dur}`);
  }
  // printAggregate always receives runs: 1 for inspect, so it prints "1 run"
  expected.push('1 run');
  expected.push('duration: 0ms');
  expected.push('tokens: ?');
  expected.push('cost: ?');
  expected.push('convergence: 0');
  expected.push(hasReviewVerdict ? 'reviewer catch rate: 0' : 'reviewer catch rate: ?');
  assert.deepEqual(logs, expected);
}

function assertListTableOutput(logs, runs) {
  const expected = ['NAME  STATUS  PHASE  BRANCH'];
  for (const run of runs) {
    const phase = run.phase ?? '-';
    expected.push(`${run.name}  ${run.status}  ${phase}  ${run.branch ?? '-'}`);
  }
  assert.deepEqual(logs, expected);
}

function assertListTableOutputWithMetrics(logs, runs) {
  const expected = ['NAME  STATUS  PHASE  BRANCH'];
  for (const run of runs) {
    const phase = run.phase ?? '-';
    expected.push(`${run.name}  ${run.status}  ${phase}  ${run.branch ?? '-'}  duration=0ms tokens=? cost=?`);
  }
  assert.deepEqual(logs, expected);
}

test('runOperationalCommand status command without --json prints formatted status', async (t) => {
  const root = await fixture(t);
  await createRun(root, 'status-demo', {
    phases: [{ phase: 'gate', kind: 'gate', role: 'gate', status: 'completed', inputSha: 'aaa', outputSha: 'bbb' }],
  });

  const { logs } = await captureConsoleLog(async () => {
    await runOperationalCommand({
      command: 'status',
      name: 'status-demo',
      json: false,
      cwd: root,
    });
  });

  assertStatusOutput(logs, 'status-demo', 'completed', 'gate', 'feat/status-demo');
});

test('runOperationalCommand status command with --json outputs JSON', async (t) => {
  const root = await fixture(t);
  await createRun(root, 'status-json', {
    phases: [{ phase: 'gate', kind: 'gate', role: 'gate', status: 'completed', inputSha: 'aaa', outputSha: 'bbb' }],
  });

  const { logs, result } = await captureConsoleLog(async () => {
    return runOperationalCommand({
      command: 'status',
      name: 'status-json',
      json: true,
      cwd: root,
    });
  });

  const parsed = JSON.parse(logs.join('\n'));
  assert.equal(parsed.name, 'status-json');
  assert.equal(parsed.status, 'completed');
  assert.equal(parsed.phase, 'gate');
  assert.equal(parsed.branch, 'feat/status-json');
  assert.equal(parsed.prUrl, null);
  assert.ok(parsed.runId);
  assert.ok(parsed.startedAt);
  assert.ok(parsed.updatedAt);
  assert.equal(parsed.phaseStartedAt, null);
  // metrics structure
  assert.equal(parsed.metrics.total.durationMs, 0);
  assert.equal(parsed.metrics.total.tokens, null);
  assert.equal(parsed.metrics.total.cost, null);
  assert.deepEqual(parsed.metrics.total.usageCoverage, {
    applicableEntries: 0,
    tokensReported: 0,
    costReported: 0,
    tokenCoverage: null,
    costCoverage: null,
  });
  assert.deepEqual(parsed.metrics.phases.gate, {
    phase: 'gate',
    entries: 1,
    attempts: 1,
    completed: 1,
    stalled: 0,
    skipped: 0,
    stallRate: 0,
    durationMs: 0,
    tokens: null,
    cost: null,
  });
  assert.equal(parsed.metrics.convergence.roundsToConverge, null);
  assert.equal(parsed.metrics.convergence.approved, false);
  assert.equal(parsed.metrics.reviewer.rounds, 0);
  assert.equal(parsed.metrics.reviewer.catchRate, null);
  assert.deepEqual(result, parsed);
});

test('runOperationalCommand status command throws when name is missing', async (t) => {
  const root = await fixture(t);
  await assert.rejects(runOperationalCommand({ command: 'status', json: false, cwd: root }), {
    message: 'status requires a run name.',
  });
});

test('runOperationalCommand inspect command without --json prints formatted inspection', async (t) => {
  const root = await fixture(t);
  await createRun(root, 'inspect-demo', {
    phases: [
      { phase: 'gate', kind: 'gate', role: 'gate', status: 'completed', inputSha: 'aaa', outputSha: 'bbb' },
      {
        phase: 'review',
        kind: 'agent',
        role: 'verdict',
        status: 'completed',
        verdict: { verdict: 'APPROVED', sha: 'bbb' },
      },
    ],
  });

  const { logs } = await captureConsoleLog(async () => {
    await runOperationalCommand({
      command: 'inspect',
      name: 'inspect-demo',
      json: false,
      cwd: root,
    });
  });

  assertInspectOutput(
    logs,
    'inspect-demo',
    'completed',
    [
      { phase: 'gate', status: 'completed' },
      { phase: 'review', status: 'completed' },
    ],
    true,
  );
});

test('runOperationalCommand inspect command with --json outputs JSON', async (t) => {
  const root = await fixture(t);
  await createRun(root, 'inspect-json', {
    phases: [{ phase: 'gate', kind: 'gate', role: 'gate', status: 'completed', inputSha: 'aaa', outputSha: 'bbb' }],
  });

  const { logs, result } = await captureConsoleLog(async () => {
    return runOperationalCommand({
      command: 'inspect',
      name: 'inspect-json',
      json: true,
      cwd: root,
    });
  });

  const parsed = JSON.parse(logs.join('\n'));
  assert.equal(parsed.name, 'inspect-json');
  assert.equal(parsed.status, 'completed');
  assert.equal(parsed.phase, 'gate');
  assert.equal(parsed.branch, 'feat/inspect-json');
  assert.equal(parsed.worktree, root);
  assert.equal(parsed.prUrl, null);
  assert.ok(parsed.runId);
  assert.ok(parsed.startedAt);
  assert.ok(parsed.updatedAt);
  assert.equal(parsed.phaseStartedAt, null);
  assert.equal(parsed.taskFile, null);
  // phases include startedAt/completedFrom manifest append
  assert.equal(parsed.phases.length, 1);
  assert.equal(parsed.phases[0].phase, 'gate');
  assert.equal(parsed.phases[0].kind, 'gate');
  assert.equal(parsed.phases[0].role, 'gate');
  assert.equal(parsed.phases[0].status, 'completed');
  assert.equal(parsed.phases[0].inputSha, 'aaa');
  assert.equal(parsed.phases[0].outputSha, 'bbb');
  assert.ok(parsed.phases[0].startedAt);
  assert.ok(parsed.phases[0].completedAt);
  // metrics
  assert.equal(parsed.metrics.total.durationMs, 0);
  assert.deepEqual(result, parsed);
});

test('runOperationalCommand inspect command throws when name is missing', async (t) => {
  const root = await fixture(t);
  await assert.rejects(runOperationalCommand({ command: 'inspect', json: false, cwd: root }), {
    message: 'inspect requires a run name.',
  });
});

test('runOperationalCommand list command without --json prints table', async (t) => {
  const root = await fixture(t);
  await createRun(root, 'list-first', { status: 'completed' });
  await createRun(root, 'list-second', { status: 'stalled', prUrl: null });

  const { logs } = await captureConsoleLog(async () => {
    await runOperationalCommand({
      command: 'list',
      json: false,
      metrics: false,
      cwd: root,
    });
  });

  assertListTableOutput(logs, [
    { name: 'list-second', status: 'stalled', phase: null, branch: 'feat/list-second' },
    { name: 'list-first', status: 'completed', phase: null, branch: 'feat/list-first' },
  ]);
});

test('runOperationalCommand list command with --json outputs JSON array', async (t) => {
  const root = await fixture(t);
  await createRun(root, 'list-json', { status: 'completed' });

  const { logs, result } = await captureConsoleLog(async () => {
    return runOperationalCommand({
      command: 'list',
      json: true,
      metrics: false,
      cwd: root,
    });
  });

  const parsed = JSON.parse(logs.join('\n'));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].name, 'list-json');
  assert.equal(parsed[0].status, 'completed');
  assert.equal(parsed[0].phase, null);
  assert.equal(parsed[0].branch, 'feat/list-json');
  assert.equal(parsed[0].worktree, root);
  assert.equal(parsed[0].prUrl, null);
  assert.ok(parsed[0].runId);
  assert.ok(parsed[0].startedAt);
  assert.ok(parsed[0].updatedAt);
  assert.equal(parsed[0].phaseStartedAt, null);
  assert.equal(parsed[0].taskFile, null);
  assert.deepEqual(result, parsed);
});

test('runOperationalCommand list command with --metrics includes metrics in output', async (t) => {
  const root = await fixture(t);
  await createRun(root, 'list-metrics', {
    phases: [{ phase: 'gate', kind: 'gate', role: 'gate', status: 'completed', inputSha: 'aaa', outputSha: 'bbb' }],
  });

  const { logs } = await captureConsoleLog(async () => {
    await runOperationalCommand({
      command: 'list',
      json: false,
      metrics: true,
      cwd: root,
    });
  });

  assertListTableOutputWithMetrics(logs, [
    { name: 'list-metrics', status: 'completed', phase: 'gate', branch: 'feat/list-metrics' },
  ]);
});

test('runOperationalCommand list command with --json --metrics includes metrics in JSON', async (t) => {
  const root = await fixture(t);
  await createRun(root, 'list-json-metrics', {
    phases: [{ phase: 'gate', kind: 'gate', role: 'gate', status: 'completed', inputSha: 'aaa', outputSha: 'bbb' }],
  });

  const { logs, result } = await captureConsoleLog(async () => {
    return runOperationalCommand({
      command: 'list',
      json: true,
      metrics: true,
      cwd: root,
    });
  });

  const parsed = JSON.parse(logs.join('\n'));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].name, 'list-json-metrics');
  assert.equal(parsed[0].status, 'completed');
  assert.equal(parsed[0].phase, 'gate');
  assert.equal(parsed[0].branch, 'feat/list-json-metrics');
  assert.equal(parsed[0].worktree, root);
  assert.equal(parsed[0].prUrl, null);
  assert.ok(parsed[0].runId);
  assert.ok(parsed[0].startedAt);
  assert.ok(parsed[0].updatedAt);
  assert.equal(parsed[0].phaseStartedAt, null);
  assert.equal(parsed[0].taskFile, null);
  assert.equal(parsed[0].metrics.total.durationMs, 0);
  assert.deepEqual(result, parsed);
});

test('runOperationalCommand metrics command without --json prints aggregate', async (t) => {
  const root = await fixture(t);
  await createRun(root, 'metrics-first', {
    phases: [{ phase: 'gate', kind: 'gate', role: 'gate', status: 'completed', inputSha: 'aaa', outputSha: 'bbb' }],
  });
  await createRun(root, 'metrics-second', {
    phases: [{ phase: 'gate', kind: 'gate', role: 'gate', status: 'completed', inputSha: 'ccc', outputSha: 'ddd' }],
  });

  const { logs } = await captureConsoleLog(async () => {
    await runOperationalCommand({
      command: 'metrics',
      json: false,
      cwd: root,
    });
  });

  assert.deepEqual(logs, [
    '2 runs',
    'duration: 0ms',
    'tokens: ?',
    'cost: ?',
    'convergence: 0',
    'reviewer catch rate: ?',
  ]);
});

test('runOperationalCommand metrics command with --json outputs JSON', async (t) => {
  const root = await fixture(t);
  await createRun(root, 'metrics-json', {
    phases: [{ phase: 'gate', kind: 'gate', role: 'gate', status: 'completed', inputSha: 'aaa', outputSha: 'bbb' }],
  });

  const { logs, result } = await captureConsoleLog(async () => {
    return runOperationalCommand({
      command: 'metrics',
      json: true,
      cwd: root,
    });
  });

  const parsed = JSON.parse(logs.join('\n'));
  assert.equal(parsed.runs, 1);
  assert.equal(parsed.total.durationMs, 0);
  assert.equal(parsed.total.tokens, null);
  assert.equal(parsed.total.cost, null);
  assert.deepEqual(parsed.total.usageCoverage, {
    applicableEntries: 0,
    tokensReported: 0,
    costReported: 0,
    tokenCoverage: null,
    costCoverage: null,
  });
  assert.deepEqual(parsed.phases.gate, {
    phase: 'gate',
    entries: 1,
    attempts: 1,
    completed: 1,
    stalled: 0,
    skipped: 0,
    stallRate: 0,
    durationMs: 0,
    tokens: null,
    cost: null,
  });
  assert.equal(parsed.convergence.runs, 1);
  assert.equal(parsed.convergence.converged, 0);
  assert.equal(parsed.convergence.stalled, 1);
  assert.equal(parsed.convergence.convergenceRate, 0);
  assert.equal(parsed.reviewer.rounds, 0);
  assert.equal(parsed.reviewer.catchRate, null);
  assert.deepEqual(parsed.judge, { decisions: 0, repeatedBlockerStalls: 0, failedClosedStalls: 0, reviewOverrides: 0 });
  // Return value is a subset
  assert.equal(result.runs, 1);
  assert.equal(result.total.durationMs, 0);
  assert.equal(result.convergence.runs, 1);
  assert.equal(result.convergence.convergenceRate, 0);
  assert.equal(result.reviewer.rounds, 0);
});

test('runOperationalCommand throws for unknown command', async (t) => {
  const root = await fixture(t);
  await assert.rejects(runOperationalCommand({ command: 'unknown', json: false, cwd: root }), {
    message: 'Unknown command "unknown".',
  });
});

test('runOperationalCommand inspect command shows network status when present', async (t) => {
  const root = await fixture(t);
  await createRun(root, 'inspect-network', {
    phases: [{ phase: 'gate', kind: 'gate', role: 'gate', status: 'completed', inputSha: 'aaa', outputSha: 'bbb' }],
    status: 'stalled',
  });

  const statePath = join(root, '.loop/runs/inspect-network/state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  state.network = { lostAt: LOCAL_MIDNIGHT, phase: 'gate', source: 'codex', detail: 'connection lost' };
  await writeFile(statePath, JSON.stringify(state));

  const { logs } = await captureConsoleLog(async () => {
    await runOperationalCommand({
      command: 'inspect',
      name: 'inspect-network',
      json: false,
      cwd: root,
    });
  });

  assert.deepEqual(logs, [
    'inspect-network: stalled',
    'network : lost at 00:00 in gate (connection lost)',
    '  gate  completed  ?ms',
    '1 run',
    'duration: 0ms',
    'tokens: ?',
    'cost: ?',
    'convergence: 0',
    'reviewer catch rate: ?',
  ]);
});

test('runOperationalCommand inspect command shows usage limit when present', async (t) => {
  const root = await fixture(t);
  await createRun(root, 'inspect-usage', {
    phases: [{ phase: 'gate', kind: 'gate', role: 'gate', status: 'completed', inputSha: 'aaa', outputSha: 'bbb' }],
    status: 'stalled',
  });

  const statePath = join(root, '.loop/runs/inspect-usage/state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  state.usageLimit = {
    at: LOCAL_MIDNIGHT,
    phase: 'implement',
    source: 'codex',
    resetsAt: '6:00 PM',
    detail: 'usage limit reached',
  };
  await writeFile(statePath, JSON.stringify(state));

  const { logs } = await captureConsoleLog(async () => {
    await runOperationalCommand({
      command: 'inspect',
      name: 'inspect-usage',
      json: false,
      cwd: root,
    });
  });

  assert.deepEqual(logs, [
    'inspect-usage: stalled',
    'usage    : codex hit at 00:00 in implement, resets at 6:00 PM (usage limit reached)',
    '  gate  completed  ?ms',
    '1 run',
    'duration: 0ms',
    'tokens: ?',
    'cost: ?',
    'convergence: 0',
    'reviewer catch rate: ?',
  ]);
});

test('runOperationalCommand status command shows evidence when present in JSON', async (t) => {
  const root = await fixture(t);
  await createRun(root, 'status-evidence', {
    phases: [
      { phase: 'gate', kind: 'gate', role: 'gate', status: 'completed', inputSha: 'aaa', outputSha: 'bbb' },
      {
        phase: 'evidence',
        kind: 'evidence',
        role: 'evidence',
        status: 'completed',
        evidenceEvent: 'evidence-finished',
        evidence: { type: 'evidence-finished', approvedSha: 'aaa', receipts: [], outcome: 'passed' },
      },
    ],
  });

  const { logs, result } = await captureConsoleLog(async () => {
    return runOperationalCommand({
      command: 'status',
      name: 'status-evidence',
      json: true,
      cwd: root,
    });
  });

  const parsed = JSON.parse(logs.join('\n'));
  assert.ok(parsed.evidence, 'evidence field present in JSON output');
  assert.equal(parsed.evidence.type, 'evidence-finished');
  assert.equal(parsed.evidence.approvedSha, 'aaa');
  assert.deepEqual(result, parsed);
});

test('runOperationalCommand inspect command returns exact key set for inspectRunMetrics', async (t) => {
  const root = await fixture(t);
  await createRun(root, 'inspect-no-agents', {
    phases: [
      { phase: 'implement', kind: 'agent', role: 'agent', status: 'completed', inputSha: 'aaa', outputSha: 'bbb' },
    ],
  });

  const { result } = await captureConsoleLog(async () => {
    return runOperationalCommand({
      command: 'inspect',
      name: 'inspect-no-agents',
      json: true,
      cwd: root,
    });
  });

  const expectedKeys = [
    'name',
    'runId',
    'status',
    'phase',
    'phaseStartedAt',
    'branch',
    'worktree',
    'startedAt',
    'updatedAt',
    'taskFile',
    'prUrl',
    'phases',
    'metrics',
  ].sort();
  const actualKeys = Object.keys(result).sort();
  assert.deepEqual(actualKeys, expectedKeys);
});

test('runOperationalCommand list command respects custom config path', async (t) => {
  const root = await fixture(t);
  const customConfig = join(root, 'custom.config.mjs');
  await writeFile(
    customConfig,
    "export default { worktrees: false, phases: ['gate'], gate: [{ argv: ['node', '-e', 'process.exit(0)'] }], runsDir: '.loop/custom-runs' };\n",
  );
  await createRun(root, 'custom-config-run', { status: 'completed' });

  const defaultRuns = join(root, '.loop/runs/custom-config-run');
  const customRuns = join(root, '.loop/custom-runs/custom-config-run');
  await mkdir(join(root, '.loop/custom-runs'), { recursive: true });
  await rename(defaultRuns, customRuns);

  const { logs, result } = await captureConsoleLog(async () => {
    return runOperationalCommand({
      command: 'list',
      json: false,
      metrics: false,
      cwd: root,
      config: 'custom.config.mjs',
    });
  });

  assertListTableOutput(logs, [
    { name: 'custom-config-run', status: 'completed', phase: null, branch: 'feat/custom-config-run' },
  ]);
  assert.equal(result.length, 1);
  assert.equal(result[0].name, 'custom-config-run');
  assert.equal(result[0].status, 'completed');
  assert.equal(result[0].phase, null);
  assert.equal(result[0].branch, 'feat/custom-config-run');
  assert.equal(result[0].worktree, root);
  assert.equal(result[0].prUrl, null);
  assert.ok(result[0].runId);
  assert.ok(result[0].startedAt);
  assert.ok(result[0].updatedAt);
});

test('runOperationalCommand list command with empty runs directory prints "No runs found."', async (t) => {
  const root = await fixture(t);

  const { logs } = await captureConsoleLog(async () => {
    await runOperationalCommand({
      command: 'list',
      json: false,
      metrics: false,
      cwd: root,
    });
  });

  assert.deepEqual(logs, ['No runs found.']);
});

test('runOperationalCommand list command with empty runs directory returns empty array', async (t) => {
  const root = await fixture(t);

  const { result } = await captureConsoleLog(async () => {
    return runOperationalCommand({
      command: 'list',
      json: true,
      metrics: false,
      cwd: root,
    });
  });

  assert.deepEqual(result, []);
});
