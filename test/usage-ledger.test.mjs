import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { adapterFor } from '../src/adapters.mjs';
import { agyQuota, codexQuota, computeLedger, parseAgyUsage, usageLedger } from '../src/ledger.mjs';
import { computeAggregateMetrics, formatUsageTotal } from '../src/metrics.mjs';
import { detectUsageLimit } from '../src/network.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/loop.mjs', import.meta.url));

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'aloop-usage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value));
}

const call = (engine, extra = {}) => ({
  phase: 'implement',
  engine: { name: engine },
  engineInvoked: true,
  status: 'completed',
  completedAt: '2026-12-01T10:00:00.000Z',
  ...extra,
});

test('codex tokens come from the footer that closes its stderr', () => {
  const { usage } = adapterFor('codex');
  assert.deepEqual(usage({ stderr: 'exec\ntokens used\n5\nmore output\ntokens used\n10,819\n' }), { tokens: 10819 });
  assert.deepEqual(usage({ stderr: 'tokens used\r\n42\r\n' }), { tokens: 42 });
  // A footer quoted earlier by a command is not the run's own total.
  assert.equal(usage({ stderr: 'tokens used\n5\nERROR: stream disconnected\n' }), undefined);
  assert.equal(usage(), undefined);
});

test('claude quota comes from its rate limit event', () => {
  const renderer = adapterFor('claude').createRenderer();
  assert.equal(renderer.quota(), null);
  renderer.write(
    `${JSON.stringify({
      type: 'rate_limit_event',
      rate_limit_info: {
        status: 'allowed',
        unifiedWindows: {
          five_hour: { utilization: 0.29, resetsAt: 1798671000 },
          seven_day: { utilization: 0.84 },
        },
      },
    })}\n`,
  );
  renderer.end();
  assert.deepEqual(renderer.quota(), {
    windows: [
      { name: 'five_hour', usedPercent: 29, resetsAt: new Date(1798671000 * 1000).toISOString() },
      { name: 'seven_day', usedPercent: 84, resetsAt: null },
    ],
  });
  assert.equal(renderer.usage(), null);
});

test('a reset on another day keeps its date and time', () => {
  const line = "ERROR: You've hit your usage limit. Try again at Sep 14th, 2026 12:41 AM.";
  assert.equal(detectUsageLimit(line, 'codex').resetsAt, 'Sep 14th, 2026 12:41 AM');
});

test('metrics give the reported part of a total with its coverage, leaving the total unknown', () => {
  const metrics = computeAggregateMetrics([
    { phases: [call('claude', { tokens: 10, cost: 0.5 })] },
    { phases: [call('codex')] },
  ]);
  assert.equal(metrics.total.tokens, null);
  assert.equal(metrics.total.reportedTokens, 10);
  assert.equal(metrics.total.reportedCost, 0.5);
  assert.equal(metrics.phases.implement.reportedTokens, 10);
  assert.equal(metrics.phases.implement.usageCoverage.tokensReported, 1);
  assert.equal(formatUsageTotal(metrics.total, 'tokens'), '10 (partial: 1 of 2 calls)');
  assert.equal(formatUsageTotal(metrics.total, 'cost'), '0.5 (partial: 1 of 2 calls)');
  const silent = computeAggregateMetrics([{ phases: [call('codex')] }]);
  assert.equal(formatUsageTotal(silent.total, 'cost'), 'unreported (0 of 1 calls)');
  assert.equal(formatUsageTotal(computeAggregateMetrics([]).total, 'tokens'), '0');
});

test('a run with no engine calls does not mark a fully reported total as partial', () => {
  const metrics = computeAggregateMetrics([
    { phases: [{ phase: 'gate', kind: 'gate', engine: null, status: 'completed' }] },
    { phases: [call('claude', { tokens: 10, cost: 0.5 })] },
  ]);
  assert.equal(metrics.total.tokens, null);
  assert.equal(metrics.total.cost, null);
  assert.equal(formatUsageTotal(metrics.total, 'tokens'), '10');
  assert.equal(formatUsageTotal(metrics.total, 'cost'), '0.5');
});

test('agy is found through a Windows cmd shim', async () => {
  const report = JSON.stringify({
    status: 'SUCCESS',
    command: { data: { groups: [{ buckets: [{ id: 'gemini-5h', remaining_fraction: 0.5 }] }] } },
  });
  const spawned = [];
  const spawnImpl = (command, args) => {
    spawned.push([command, ...args].join(' '));
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    child.stdout.on('end', () => child.emit('close', 0, null));
    setImmediate(() => child.stdout.end(report));
    return child;
  };
  const quota = await agyQuota({
    platform: 'win32',
    env: { ComSpec: 'cmd.exe' },
    resolveExecutable: () => 'C:\\tools\\agy.cmd',
    spawnImpl,
  });
  assert.equal(quota.windows[0].usedPercent, 50);
  assert.match(spawned[0], /^cmd\.exe .*agy\.cmd.* usage.* --json/);
});

test('the ledger groups calls, limit hits, and quota readings by engine', () => {
  const rows = computeLedger([
    {
      name: 'one',
      manifest: {
        phases: [
          call('codex', { tokens: 7 }),
          call('codex', {
            status: 'stalled',
            failure: {
              usageLimit: { kind: 'quota', detail: "ERROR: You've hit your usage limit. Try again at 4:35 AM." },
            },
          }),
          call('claude', { tokens: 1, cost: 0.1, quota: { windows: [{ name: 'old' }] } }),
          call('claude', {
            completedAt: '2026-12-02T10:00:00.000Z',
            tokens: 2,
            cost: 0.2,
            quota: { windows: [{ name: 'new' }] },
          }),
          call('opencode', { role: 'judge' }),
          { phase: 'gate', kind: 'gate', engine: null },
        ],
      },
    },
  ]);
  assert.deepEqual(
    rows.map((row) => [row.engine, row.calls, row.tokens, row.tokensReported, row.costReported]),
    [
      ['claude', 2, 3, 2, 2],
      ['codex', 2, 7, 1, 0],
    ],
  );
  assert.equal(rows[0].quota.windows[0].name, 'new');
  assert.equal(rows[1].cost, null);
  // Older manifests stored only the message.
  assert.equal(rows[1].limitHits[0].resetsAt, '4:35 AM');
  assert.deepEqual(
    computeLedger([{ name: 'one', manifest: { phases: [call('codex')] } }], {
      since: Date.parse('2026-12-02T00:00:00Z'),
    }),
    [],
  );
});

test('codex quota is the newest reading in its session logs', async (t) => {
  const home = await tempDir(t);
  assert.equal(await codexQuota({ home }), null);
  const reading = (timestamp, used) =>
    JSON.stringify({
      timestamp,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        rate_limits: {
          primary: { used_percent: used, window_minutes: 300, resets_at: 1798640934 },
          secondary: { used_percent: 1, window_minutes: 10080 },
        },
      },
    });
  const day = join(home, 'sessions', '2026', '12', '30');
  await writeJson(join(day, 'a.jsonl'), `${reading('2026-12-30T09:00:00Z', 4)}\n{"rate_limits": half`);
  await writeJson(join(day, 'b.jsonl'), `${reading('2026-12-30T08:00:00Z', 2)}\n`);
  const quota = await codexQuota({ home });
  assert.equal(quota.asOf, '2026-12-30T09:00:00Z');
  assert.deepEqual(
    quota.windows.map((window) => [window.name, window.usedPercent]),
    [
      ['five_hour', 4],
      ['seven_day', 1],
    ],
  );
});

test('codex quota finds a resumed session filed under an old start date', async (t) => {
  const home = await tempDir(t);
  const session = async (month, used, hour) => {
    const path = join(home, 'sessions', '2026', month, '01', 'rollout.jsonl');
    const event = {
      timestamp: `2026-12-30T${hour}:00:00Z`,
      payload: { type: 'token_count', rate_limits: { primary: { used_percent: used, window_minutes: 300 } } },
    };
    await writeJson(path, event);
    const written = new Date(event.timestamp);
    await utimes(path, written, written);
  };
  // More newer day directories than were ever searched.
  for (const month of ['09', '10', '11', '12']) await session(month, 5, '08');
  await session('01', 60, '11');
  const quota = await codexQuota({ home });
  assert.deepEqual([quota.asOf, quota.windows[0].usedPercent], ['2026-12-30T11:00:00Z', 60]);
});

test('a saved quota reading survives a window that excludes its call', () => {
  const phases = [
    call('claude', { quota: { windows: [{ name: 'saved' }] } }),
    call('claude', { completedAt: '2026-12-03T00:00:00.000Z' }),
  ];
  const [row] = computeLedger([{ name: 'one', manifest: { phases } }], { since: Date.parse('2026-12-02T00:00:00Z') });
  assert.equal(row.calls, 1);
  assert.equal(row.quota.windows[0].name, 'saved');
});

test('codex quota looks past sessions without a reading, within a bound', async (t) => {
  const home = await tempDir(t);
  const session = async (name, hour, content) => {
    const path = join(home, 'sessions', '2026', '12', '30', `${name}.jsonl`);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
    const written = new Date(Date.UTC(2026, 11, 30, hour));
    await utimes(path, written, written);
  };
  const reading = JSON.stringify({
    timestamp: '2026-12-30T01:00:00Z',
    payload: { type: 'token_count', rate_limits: { primary: { used_percent: 7, window_minutes: 300 } } },
  });
  await session('reading', 1, reading);
  for (let index = 0; index < 20; index += 1) await session(`empty-${index}`, 2, '{}');
  assert.equal((await codexQuota({ home })).windows[0].usedPercent, 7);
  for (let index = 20; index < 100; index += 1) await session(`empty-${index}`, 2, '{}');
  assert.equal(await codexQuota({ home }), null);
});

test('an engine idle in the window is listed when it has a quota reading', async () => {
  const phases = [call('claude', { quota: { windows: [{ name: 'saved' }] } }), call('codex'), call('opencode')];
  const runs = [{ name: 'one', manifest: { phases } }];
  const since = Date.parse('2026-12-02T00:00:00Z');
  const codex = async () => ({ asOf: 'now', source: 'codex session log', windows: [] });
  const rows = await usageLedger(runs, { since, codex });
  assert.deepEqual(
    rows.map((row) => [row.engine, row.calls, row.quota?.source]),
    [
      ['claude', 0, 'run'],
      ['codex', 0, 'codex session log'],
    ],
  );
});

test('a failed live read says so instead of asking for --live', async (t) => {
  const root = await tempDir(t);
  await exec('git', ['init', '-q'], { cwd: root });
  await writeJson(join(root, '.loop', 'runs', 'one', 'manifest.json'), { phases: [call('agy')] });
  // An `agy` that fails, ahead of any real one, in both shell dialects.
  const bin = join(root, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'agy'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await writeFile(join(bin, 'agy.cmd'), '@exit /b 1\r\n');
  const env = { ...process.env };
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
  env[pathKey] = `${bin}${delimiter}${env[pathKey]}`;

  const { stdout } = await exec(process.execPath, [cli, 'usage', '--live'], { cwd: root, env });
  assert.match(stdout, /quota {2}: live reading unavailable/);
  const offline = await exec(process.execPath, [cli, 'usage'], { cwd: root, env });
  assert.match(offline.stdout, /quota {2}: not read \(use --live\)/);
  await writeJson(join(root, '.loop', 'runs', 'one', 'manifest.json'), {
    phases: [call('claude', { quota: { windows: [{ name: 'saved', usedPercent: 3 }] } })],
  });
  // The call is long before the window, so the row has no calls to total.
  const idle = await exec(process.execPath, [cli, 'usage', '--days', '1'], { cwd: root, env });
  assert.match(idle.stdout, /^claude\n {2}calls {2}: 0\n {2}tokens : - \(no engine calls\)\n {2}cost {3}: - /);
  assert.match(idle.stdout, /saved 3% used/);
});

test('agy quota is read only when asked for, and unexpected output yields none', async () => {
  const report = JSON.stringify({
    status: 'SUCCESS',
    command: { data: { groups: [{ buckets: [{ id: 'gemini-5h', remaining_fraction: 0.88, reset_time: 'later' }] }] } },
  });
  assert.deepEqual(parseAgyUsage(report), [{ name: 'gemini-5h', usedPercent: 12, resetsAt: 'later' }]);
  assert.equal(parseAgyUsage('quota: fine'), null);
  assert.equal(await agyQuota({ run: async () => Promise.reject(new Error('missing')) }), null);
  const runs = [{ name: 'one', manifest: { phases: [call('agy')] } }];
  let asked = 0;
  const agy = async () => {
    asked += 1;
    return { asOf: 'now', source: 'agy usage', windows: [] };
  };
  assert.equal((await usageLedger(runs, { agy }))[0].quota, null);
  assert.equal(asked, 0);
  assert.equal((await usageLedger(runs, { agy, live: true }))[0].quota.source, 'agy usage');
});

test('aloop usage prints each engine without filling in what was not reported', async (t) => {
  const root = await tempDir(t);
  await exec('git', ['init', '-q'], { cwd: root });
  await writeJson(join(root, '.loop', 'runs', 'one', 'manifest.json'), {
    phases: [call('codex'), call('opencode', { tokens: 5, cost: 0 })],
  });
  const env = { ...process.env, CODEX_HOME: join(root, 'codex-home') };
  const { stdout } = await exec(process.execPath, [cli, 'usage'], { cwd: root, env });
  assert.match(stdout, /^codex\n {2}calls {2}: 1\n {2}tokens : unreported \(0 of 1 calls\)/);
  assert.match(stdout, /quota {2}: no reading in recent Codex session logs/);
  assert.match(stdout, /opencode\n {2}calls {2}: 1\n {2}tokens : 5\n {2}cost {3}: 0\n/);
  assert.match(stdout, /quota {2}: not exposed by this engine/);
  const json = JSON.parse((await exec(process.execPath, [cli, 'usage', root, '--json'], { env })).stdout);
  assert.equal(json.runs, 1);
  assert.equal(json.engines[0].tokens, null);
  // Two paths into one repository name one set of runs.
  await mkdir(join(root, 'src'));
  const twice = JSON.parse(
    (await exec(process.execPath, [cli, 'usage', '.', './src', '--json'], { cwd: root, env })).stdout,
  );
  assert.equal(twice.runs, 1);
  assert.deepEqual(
    twice.engines.map((engine) => engine.calls),
    [1, 1],
  );
  await assert.rejects(exec(process.execPath, [cli, 'metrics', '--live'], { cwd: root }), /only valid with usage/);
});

test('a run records the tokens and quota its engine reports outside stdout', async (t) => {
  const root = await tempDir(t);
  const adapters = fileURLToPath(new URL('../src/adapters.mjs', import.meta.url));
  const event = JSON.stringify({
    type: 'rate_limit_event',
    rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.5 } } },
  });
  const script = `console.log(${JSON.stringify(event)}); console.error('tokens used\\n1,234');`;
  const argv = JSON.stringify([process.execPath, '-e', script]);
  await writeFile(
    join(root, 'loop.config.mjs'),
    `import { adapterFor } from ${JSON.stringify(pathToFileURL(adapters).href)};
export default { worktrees: false, phases: ['implement'], engines: { default: 'fake' },
  adapters: { fake: {
    command() { const [command, ...args] = ${argv}; return { command, args }; },
    createRenderer: () => adapterFor('claude').createRenderer(),
    usage: (output) => adapterFor('codex').usage(output),
  } } };`,
  );
  await writeFile(join(root, 'task.md'), '# Task\n');
  await writeFile(join(root, '.gitignore'), '.loop/\n');
  const git = (...args) => exec('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root });
  await git('init', '-q', '-b', 'master');
  await git('add', '.');
  await git('commit', '-q', '-m', 'fixture');
  // The phase itself stalls (the fake engine commits nothing); its usage counts either way.
  await exec(process.execPath, [cli, '--task-file', 'task.md', '--name', 'demo', '--yes', '--no-tui'], {
    cwd: root,
  }).catch(() => {});
  const manifest = JSON.parse(await readFile(join(root, '.loop', 'runs', 'demo', 'manifest.json'), 'utf8'));
  const entry = manifest.phases.find((phase) => phase.engineInvoked);
  assert.equal(entry.tokens, 1234);
  assert.deepEqual(entry.quota, { windows: [{ name: 'five_hour', usedPercent: 50, resetsAt: null }] });
});
