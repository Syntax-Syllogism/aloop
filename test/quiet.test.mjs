import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseLoopArgs, usage } from '../bin/loop.mjs';
import { loadConfig } from '../src/config.mjs';
import { hashConfig } from '../src/manifest.mjs';
import { createNetworkMonitor, detectNetworkSignal, detectUsageLimit } from '../src/network.mjs';
import { banner, log, resetRenderer, setRenderer, writeOutput } from '../src/reporter.mjs';
import { createQuietRenderer, formatDuration, resolveQuiet } from '../src/quiet.mjs';

const MINUTE = 60 * 1000;

function fakeOutput() {
  const chunks = [];
  return { write: (chunk) => chunks.push(chunk), chunks, lines: () => chunks.join('').split('\n').filter(Boolean) };
}

function fakeClock(start = new Date(2026, 8, 27, 14, 2).getTime()) {
  let current = start;
  return {
    now: () => current,
    advance: (ms) => {
      current += ms;
    },
  };
}

function fakeTimers() {
  const timers = { set: [], cleared: [] };
  return {
    timers,
    setInterval: (callback, ms) => {
      const timer = {
        callback,
        ms,
        unref() {
          this.unrefed = true;
        },
      };
      timers.set.push(timer);
      return timer;
    },
    clearInterval: (timer) => timers.cleared.push(timer),
    tick: () => timers.set.at(-1).callback(),
  };
}

function quietFixture(heartbeatMs = 10 * MINUTE, network) {
  const output = fakeOutput();
  const clock = fakeClock();
  const timers = fakeTimers();
  const renderer = createQuietRenderer({
    heartbeatMs,
    network,
    output,
    now: clock.now,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
  });
  return { output, clock, timers, renderer };
}

const npmDnsError =
  'npm error network request to https://registry.npmjs.org/example failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org';

test('network detector recognizes engine and command diagnostics', () => {
  for (const line of [
    'ERROR: Reconnecting... waiting for network',
    'ERROR codex_api::endpoint::responses_websocket: failed to connect to Responses WebSocket stage=Unknown',
    'ERROR codex_models_manager::manager: failed to refresh available models: Connection failed: error sending request',
    'warning: Falling back from WebSockets to HTTPS transport. stream disconnected before completion: No such host is known. (os error 11001)',
    'No such host is known.',
    '(os error 11001)',
    'stream disconnected before completion',
    'stream disconnected before completion: error sending request for url (https://chatgpt.com/backend-api/codex/responses)',
    'failed to lookup address information: nodename nor servname provided',
    'ERROR codex_api::endpoint::responses_websocket: failed to connect to websocket: IO error: failed to lookup address information: Try again',
  ])
    assert.deepEqual(detectNetworkSignal(line, 'codex'), { kind: 'lost', detail: line });
  assert.equal(detectNetworkSignal('ERROR: Reconnecting... 2/5', 'codex').kind, 'retrying');
  assert.equal(
    detectNetworkSignal(
      'failed to refresh available models: stream disconnected before completion: failed to decode models response: unknown variant',
      'codex',
    ),
    null,
  );
  for (const line of [
    'API Error: Connection error',
    'API Error: Request timed out',
    'Unable to connect to API',
    'ENOTFOUND',
    'EAI_AGAIN',
    'ECONNREFUSED',
    'ECONNRESET',
    'ETIMEDOUT',
    'fetch failed',
    npmDnsError,
  ])
    assert.deepEqual(detectNetworkSignal(line, 'claude'), { kind: 'lost', detail: line });
  for (const line of [
    'getaddrinfo ENOTFOUND',
    'EAI_AGAIN',
    'fatal: Could not resolve host',
    'npm ERR! network',
    'npm error network',
    npmDnsError,
  ]) {
    assert.deepEqual(detectNetworkSignal(line), { kind: 'lost', detail: line });
  }
  assert.equal(detectNetworkSignal('patched the tests', 'codex'), null);
});

test('network detector ignores diagnostics quoted in codex tool output', () => {
  // Lines codex printed while reading, diffing, and grepping a test fixture.
  for (const line of [
    String.raw`const script = ${"`${phase === 'implement' ? 'console.error(\"ERROR: Reconnecting... 2/5\");' : ''}"}`,
    String.raw`221-    const script = ${"`${phase === 'implement' ? 'console.error(\"ERROR: Reconnecting... 2/5\");' : ''}"}`,
    "+    const detail = 'ERROR: Reconnecting... waiting for network';",
    "test/quiet.test.mjs:73:    'stream disconnected before completion',",
    "assert.equal(detectNetworkSignal('ERROR: Reconnecting... 2/5', 'codex').kind, 'retrying');",
    npmDnsError,
    "const hint = 'npm error network';",
    "const error = 'failed to lookup address information: Try again';",
  ])
    assert.equal(detectNetworkSignal(line, 'codex'), null, line);
});

test('Codex reports a genuine incident and recovers when a model message resumes on stderr', async () => {
  const clock = fakeClock();
  const saved = [];
  const monitor = createNetworkMonitor({
    name: 'demo',
    now: clock.now,
    log() {},
    persist: (state) => saved.push(state),
  });
  const command = monitor.observe('implement', 'codex', 'start', 'codex');
  command.write(`${npmDnsError}\n`, 'stderr');
  assert.equal(monitor.current('start'), null);
  assert.equal(monitor.failure('implement', 'start'), null);
  command.write('ERROR: Reconnecting... 1/5\n', 'stderr');
  command.write(`${npmDnsError}\nWARN: retrying the connection\n`, 'stderr');
  assert.equal(monitor.current('start').restoredAt, null);
  clock.advance(3 * MINUTE);
  command.write('\x1b[35mcodex\x1b[0m\nWorking again\n', 'stderr');
  await command.end();
  assert.deepEqual(
    saved.map(({ restoredAt }) => restoredAt),
    [null, new Date(clock.now()).toISOString()],
  );
  assert.equal(monitor.failure('implement', 'start'), null);
});

test('usage limits are recognized with their reset time', () => {
  const codex =
    'ERROR: You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 6:25 PM.';
  assert.deepEqual(detectUsageLimit(codex, 'codex'), { kind: 'quota', detail: codex, resetsAt: '6:25 PM' });
  assert.equal(detectUsageLimit("ERROR: You've hit your usage limit.", 'codex').resetsAt, null);
  assert.equal(detectUsageLimit(codex, 'claude'), null);
  assert.equal(detectUsageLimit(codex, null), null);
  assert.equal(detectUsageLimit(`  console.error("${codex}")`, 'codex'), null);
  assert.equal(detectUsageLimit('5-hour limit reached ∙ resets 3pm', 'claude').resetsAt, '3pm');
  assert.equal(
    detectUsageLimit("You've hit your limit · resets 3pm (Europe/London)", 'claude').resetsAt,
    '3pm (Europe/London)',
  );
  const epoch = Date.UTC(2026, 11, 10, 18, 25) / 1000;
  const reset = new Date(epoch * 1000);
  const clock = `${String(reset.getHours()).padStart(2, '0')}:${String(reset.getMinutes()).padStart(2, '0')}`;
  assert.equal(detectUsageLimit(`Claude AI usage limit reached|${epoch}`, 'claude').resetsAt, clock);
  assert.equal(detectUsageLimit('patched the usage limit tests', 'claude'), null);
});

test('usage limits take precedence over network signals in the stall reason', async () => {
  const clock = fakeClock();
  const logs = [];
  const saved = [];
  const monitor = createNetworkMonitor({
    name: 'demo',
    now: clock.now,
    log: (line) => logs.push(line),
    persist() {},
    persistUsageLimit: async (snapshot) => {
      saved.push(snapshot);
    },
    resumePhase: (phase) => (phase === 'address' ? 'review' : phase),
  });
  const command = monitor.observe('address', 'codex', 'start', 'codex');
  command.write('ERROR: Reconnecting... 2/5\n', 'stderr');
  const limit =
    'ERROR: You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at 6:25 PM.';
  command.write(
    `${limit}
${limit}
`,
    'stderr',
  );
  await command.end();
  assert.equal(logs.filter((line) => /usage: codex hit its usage limit\. It resets at 6:25 PM/.test(line)).length, 1);
  assert.equal(saved.length, 1);
  assert.deepEqual(
    { phase: saved[0].phase, source: saved[0].source, resetsAt: saved[0].resetsAt },
    { phase: 'address', source: 'codex', resetsAt: '6:25 PM' },
  );
  const reason = monitor.failure('address', 'start');
  assert.match(reason, /^address failed: codex usage limit reached \(ERROR: You/);
  assert.match(reason, /Wait for the reset at 6:25 PM, then resume with: aloop --resume --name demo --from review$/);
  assert.doesNotMatch(reason, /network/);
  assert.equal(monitor.failure('address', 'next invocation'), null);
  monitor.observe('address', 'codex', 'retry', 'codex');
  assert.equal(monitor.failure('address', 'retry'), null);
});

test('claude tool results never count as network or usage diagnostics', async () => {
  const logs = [];
  const monitor = createNetworkMonitor({ name: 'demo', log: (line) => logs.push(line), persist() {} });
  const command = monitor.observe('implement', 'claude', 'start', 'claude');
  const toolResult = {
    type: 'user',
    message: { content: [{ type: 'tool_result', content: 'ECONNRESET\nClaude AI usage limit reached|1765400000' }] },
    tool_use_result: { stdout: 'API Error: Connection error' },
  };
  command.write(
    `${JSON.stringify(toolResult)}
`,
    'stdout',
  );
  await command.end();
  assert.deepEqual(logs, []);
  assert.equal(monitor.failure('implement', 'start'), null);
});

test('Claude prose and successful results do not count as network diagnostics', async () => {
  for (const event of [
    { type: 'assistant', message: { content: [{ type: 'text', text: 'ECONNREFUSED and fetch failed' }] } },
    { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'fetch failed' }] } },
    { type: 'result', is_error: false, result: 'API Error: Connection error' },
    { type: 'system', message: 'API Error: Connection error' },
    { type: 'api_error', error: { message: 'API Error: Connection error' } },
    { type: 'result', is_error: true, errors: ['API Error: Connection error'] },
  ]) {
    const monitor = createNetworkMonitor({ name: 'demo', log() {}, persist() {} });
    const command = monitor.observe('implement', 'claude', 'start', 'claude');
    command.write(`${JSON.stringify(event)}\n`, 'stdout');
    await command.end();
    const diagnostic = event.type === 'system' || event.type === 'api_error' || event.is_error === true;
    assert.equal(Boolean(monitor.current('start')), diagnostic, JSON.stringify(event));
  }
});

test('Gemini and agy prose, echoed prompts, and tool output do not count as network diagnostics', async () => {
  const cases = [
    ['gemini', { type: 'message', role: 'assistant', content: 'Could not resolve host' }, false],
    ['gemini', { type: 'message', role: 'user', content: 'EAI_AGAIN' }, false],
    [
      'gemini',
      { type: 'tool_result', status: 'error', error: { message: 'Could not resolve host' }, output: 'EAI_AGAIN' },
      false,
    ],
    ['gemini', { type: 'result', status: 'success', error: { message: 'EAI_AGAIN' } }, false],
    ['gemini', { type: 'result', error: { message: 'Could not resolve host' } }, true],
    ['gemini', { type: 'error', message: 'Could not resolve host' }, true],
    ['gemini', { type: 'result', status: 'error', error: { message: 'EAI_AGAIN' } }, true],
    ['gemini', 'Could not resolve host', true],
    [
      'agy',
      { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Could not resolve host' } },
      false,
    ],
    ['agy', { event: 'step_update', step_update: { step_type: 'user_input', text: 'EAI_AGAIN' } }, false],
    [
      'agy',
      {
        event: 'step_update',
        step_update: { step_type: 'tool', state: 'DONE', tool_info: { error: 'Could not resolve host' } },
      },
      false,
    ],
    [
      'agy',
      { event: 'step_update', step_update: { step_type: 'tool', state: 'DONE', tool_info: { output: 'EAI_AGAIN' } } },
      false,
    ],
    ['agy', { event: 'result', result: { status: 'SUCCESS', error: 'Could not resolve host' } }, false],
    ['agy', { event: 'result', result: { error: 'EAI_AGAIN' } }, false],
    ['agy', { event: 'result', result: { status: 'ERROR', error: 'EAI_AGAIN' } }, true],
    ['agy', 'EAI_AGAIN', true],
  ];
  for (const [engine, event, diagnostic] of cases) {
    const monitor = createNetworkMonitor({ name: 'demo', log() {}, persist() {} });
    const command = monitor.observe('implement', engine, 'start', engine);
    const line = typeof event === 'string' ? event : JSON.stringify(event);
    command.write(`${line}\n`, 'stdout');
    await command.end();
    assert.equal(Boolean(monitor.current('start')), diagnostic, `${engine}: ${line}`);
  }
});

test('Claude usage limits count only in diagnostic events or plain text', async () => {
  const limit = 'Claude AI usage limit reached';
  for (const [event, diagnostic] of [
    [{ type: 'assistant', message: { content: [{ type: 'text', text: limit }] } }, false],
    [{ type: 'assistant', message: { content: [{ type: 'thinking', thinking: limit }] } }, false],
    [{ type: 'result', is_error: false, result: limit }, false],
    [{ type: 'system', message: limit }, true],
    [{ type: 'api_error', error: { message: limit } }, true],
    [{ type: 'error', message: limit }, true],
    [{ type: 'result', is_error: true, errors: [limit] }, true],
    [limit, true],
  ]) {
    const saved = [];
    const monitor = createNetworkMonitor({
      name: 'demo',
      log() {},
      persist() {},
      persistUsageLimit: (snapshot) => saved.push(snapshot.detail),
    });
    const command = monitor.observe('implement', 'claude', 'start', 'claude');
    const line = typeof event === 'string' ? event : JSON.stringify(event);
    command.write(`${line}\n`, 'stdout');
    await command.end();
    assert.deepEqual(saved, diagnostic ? [limit] : [], line);
    const failure = monitor.failure('implement', 'start');
    if (diagnostic) assert.match(failure, /claude usage limit reached/);
    else assert.equal(failure, null, line);
  }
});

test('quiet network notices deduplicate, take over the heartbeat, then re-arm after recovery', async () => {
  const startedAt = 'phase start';
  const { output, clock, timers, renderer } = quietFixture(undefined, () => monitor.current(startedAt));
  const snapshots = [];
  const monitor = createNetworkMonitor({
    name: 'demo',
    now: clock.now,
    log: renderer.log,
    persist: (snapshot) => snapshots.push(snapshot),
  });
  const command = monitor.observe('implement', 'claude', startedAt, 'claude');
  renderer.banner('implement');
  renderer.output('unrelated output\n');
  command.write('{"type":"result","is_error":true,"errors":["API Error: Connec', 'stdout');
  assert.equal(output.lines().length, 1);
  command.write('tion error"]}\n', 'stdout');
  assert.match(output.lines().at(-1), /^\[14:02\].*network: claude lost.*API Error: Connection error/);
  command.write('API Error: Request timed out\n', 'stderr');
  command.write('other diagnostic\n', 'stderr');
  assert.equal(output.lines().length, 2);
  clock.advance(3 * MINUTE + 12_000);
  timers.tick();
  assert.match(output.lines().at(-1), /network lost 3m ago \(last: API Error: Request timed out\)$/);
  assert.doesNotMatch(output.lines().at(-1), /unrelated output/);
  command.write('{"type":"assistant","message":{"content":[{"type":"text","text":"Working again"}]}}\n', 'stdout');
  assert.equal(output.lines().at(-1), '[14:05] network: connection restored after 3m 12s');
  command.write('still working\n', 'stdout');
  assert.equal(output.lines().length, 4);
  command.write('Unable to connect to API', 'stderr');
  await command.end();
  assert.match(output.lines().at(-1), /network: claude lost its connection/);
  assert.equal(snapshots.length, 3);
  assert.ok(snapshots[1].restoredAt);
  assert.equal(snapshots[2].restoredAt, null);
  assert.equal(monitor.current('next phase'), null);
  renderer.stop();
});

test('network failures retain recently recovered signals for two minutes', async () => {
  const clock = fakeClock();
  const monitor = createNetworkMonitor({ name: 'demo', now: clock.now, log() {}, persist() {} });
  const command = monitor.observe('gate', 'gate', 'start');
  command.write('npm error network\n', 'stderr');
  command.write('resumed output\n', 'stdout');
  await command.end();
  clock.advance(2 * MINUTE);
  assert.match(monitor.failure('gate', 'start'), /gate failed: network connection lost.*--from gate/);
  assert.equal(monitor.failure('gate', 'next invocation'), null);
  clock.advance(1);
  assert.equal(monitor.failure('gate', 'start'), null);
});

test('quiet renderer drops raw output but prints banners and log lines', () => {
  const { output, renderer } = quietFixture();
  setRenderer(renderer);
  try {
    banner('implement');
    writeOutput('SECRET-STREAM\n');
    log('  review: approve');
  } finally {
    renderer.stop();
    resetRenderer();
  }
  const text = output.chunks.join('');
  assert.doesNotMatch(text, /SECRET-STREAM/);
  assert.match(text, /^\[14:02\] ── implement ─+\n/);
  assert.match(text, /\n {2}review: approve\n$/);
});

test('heartbeat reports phase, time in phase, total time, and last line', () => {
  const { output, clock, timers, renderer } = quietFixture();
  renderer.banner('implement');
  renderer.output('foo\n');
  clock.advance(10 * MINUTE);
  timers.tick();
  assert.equal(timers.timers.set.at(-1).ms, 10 * MINUTE);
  assert.equal(timers.timers.set.at(-1).unrefed, true);
  assert.match(output.lines().at(-1), /^\[\d\d:\d\d\] implement · 10m in phase · 10m total · last: foo$/);
  renderer.stop();
});

test('banner resets the phase clock and restarts the heartbeat timer', () => {
  const { output, clock, timers, renderer } = quietFixture();
  renderer.banner('implement');
  clock.advance(25 * MINUTE);
  const before = timers.timers.set.length;
  renderer.banner('review (round 1/3)');
  assert.equal(timers.timers.set.length, before + 1);
  assert.ok(timers.timers.cleared.includes(timers.timers.set[before - 1]));
  clock.advance(10 * MINUTE);
  timers.tick();
  assert.equal(output.lines().at(-1), '[14:37] review (round 1/3) · 10m in phase · 35m total');
  renderer.stop();
});

test('heartbeat before any banner labels the phase setup', () => {
  const { output, clock, timers, renderer } = quietFixture();
  clock.advance(MINUTE * 2);
  timers.tick();
  assert.equal(output.lines().at(-1), '[14:04] setup · 2m in phase · 2m total');
  renderer.stop();
});

test('last line handles chunks, ANSI, carriage returns, truncation, and partial lines', () => {
  const { output, timers, renderer } = quietFixture();
  renderer.banner('gate');
  renderer.output('par');
  timers.tick();
  assert.match(output.lines().at(-1), / · last: par$/, 'partial line is the fallback');
  renderer.output('tial one\n\n   \n');
  timers.tick();
  assert.match(output.lines().at(-1), / · last: partial one$/, 'blank lines do not clobber the last line');
  renderer.output('\x1b[32mgreen\x1b[0m text\n');
  timers.tick();
  assert.match(output.lines().at(-1), / · last: green text$/);
  renderer.output('progress 10%\rprogress 50%\rprogress 90%\r\n');
  timers.tick();
  assert.match(output.lines().at(-1), / · last: progress 90%$/);
  renderer.output(`${'x'.repeat(300)}\n`);
  timers.tick();
  const last = output.lines().at(-1).split(' · last: ')[1];
  assert.equal(last.length, 120);
  assert.ok(last.endsWith('…'));
  renderer.stop();
});

test('heartbeatMs 0 creates no timer but still prints transitions', () => {
  const { output, timers, renderer } = quietFixture(0);
  renderer.banner('implement');
  assert.equal(timers.timers.set.length, 0);
  assert.match(output.lines()[0], /── implement/);
  renderer.stop();
});

test('stop clears the timer and silences the renderer', () => {
  const { output, timers, renderer } = quietFixture();
  const timer = timers.timers.set.at(-1);
  renderer.stop();
  assert.ok(timers.timers.cleared.includes(timer));
  const count = output.chunks.length;
  timer.callback();
  renderer.log('late');
  assert.equal(output.chunks.length, count);
});

test('formatDuration renders minutes and hours', () => {
  assert.equal(formatDuration(30 * 1000), '<1m');
  assert.equal(formatDuration(59 * MINUTE + 59 * 1000), '59m');
  assert.equal(formatDuration(65 * MINUTE), '1h05m');
});

test('resolveQuiet applies CLI over config over defaults', () => {
  assert.deepEqual(resolveQuiet({}, { quiet: false, heartbeatMinutes: 10 }), {
    enabled: false,
    heartbeatMs: 10 * MINUTE,
  });
  assert.deepEqual(resolveQuiet({}, { quiet: true, heartbeatMinutes: 10 }), {
    enabled: true,
    heartbeatMs: 10 * MINUTE,
  });
  assert.deepEqual(resolveQuiet({ quiet: true }, {}), { enabled: true, heartbeatMs: 10 * MINUTE });
  assert.deepEqual(resolveQuiet({ heartbeatMinutes: 3 }, { quiet: false, heartbeatMinutes: 10 }), {
    enabled: true,
    heartbeatMs: 3 * MINUTE,
  });
  assert.equal(resolveQuiet({ noQuiet: true }, { quiet: true, heartbeatMinutes: 10 }).enabled, false);
  assert.deepEqual(resolveQuiet({ quiet: true }, { quiet: false, heartbeatMinutes: 5 }), {
    enabled: true,
    heartbeatMs: 5 * MINUTE,
  });
  assert.deepEqual(resolveQuiet({ heartbeatMinutes: 0 }, {}), { enabled: true, heartbeatMs: 0 });
});

test('quiet CLI flags parse and validate', () => {
  assert.equal(parseLoopArgs(['-f', 'wi.md', '--quiet']).quiet, true);
  assert.equal(parseLoopArgs(['-f', 'wi.md', '--no-quiet']).noQuiet, true);
  assert.equal(parseLoopArgs(['-f', 'wi.md', '--heartbeat', '2.5']).heartbeatMinutes, 2.5);
  assert.equal(parseLoopArgs(['-f', 'wi.md', '--heartbeat', '0']).heartbeatMinutes, 0);
  assert.throws(
    () => parseLoopArgs(['-f', 'wi.md', '--heartbeat=-1']),
    /--heartbeat must be a non-negative number of minutes/,
  );
  assert.throws(() => parseLoopArgs(['-f', 'wi.md', '--heartbeat', 'x']), /--heartbeat must be/);
  assert.throws(() => parseLoopArgs(['-f', 'wi.md', '--heartbeat', '']), /--heartbeat must be/);
  assert.throws(() => parseLoopArgs(['-f', 'wi.md', '--quiet', '--no-quiet']), /mutually exclusive/);
  assert.match(usage(), /--quiet/);
  assert.match(usage(), /--heartbeat <min>/);
});

test('loadConfig defaults and validates quiet settings', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'loop-quiet-config-'));
  const config = await loadConfig(cwd, { gate: ['true'] });
  assert.equal(config.quiet, false);
  assert.equal(config.heartbeatMinutes, 10);
  await assert.rejects(loadConfig(cwd, { gate: ['true'], quiet: 'yes' }), /`quiet` must be a boolean/);
  await assert.rejects(
    loadConfig(cwd, { gate: ['true'], heartbeatMinutes: -1 }),
    /`heartbeatMinutes` must be a nonnegative number/,
  );
  await assert.rejects(loadConfig(cwd, { gate: ['true'], heartbeatMinutes: '5' }), /`heartbeatMinutes`/);
});

test('display-only quiet settings do not change the config hash', () => {
  const base = { gate: ['npm test'], maxRounds: 3 };
  assert.equal(
    hashConfig({ ...base, quiet: false, heartbeatMinutes: 10 }),
    hashConfig({ ...base, quiet: true, heartbeatMinutes: 1 }),
  );
  assert.equal(hashConfig({ ...base, quiet: true }), hashConfig(base));
  assert.notEqual(hashConfig({ ...base, maxRounds: 2 }), hashConfig(base));
});
