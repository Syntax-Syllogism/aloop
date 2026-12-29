import './fast-process-identity.mjs';
import { stubCommand } from './stub-command.mjs';
import { mkdir, mkdtemp, readFile, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hashConfig } from '../src/manifest.mjs';
import { RunState } from '../src/state.mjs';
import { cancelRun } from '../src/run-control.mjs';
import { runLoop } from '../src/pipeline.mjs';
import {
  incidentKey,
  normalizeDecisionHookConfig,
  parseBlockedLines,
  recordRunIncident,
  recordRunResolution,
} from '../src/decision-hook.mjs';
import { repoFixture } from './loop-fixtures.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/loop.mjs', import.meta.url));

async function decisionStub(directory, logPath, { failRules = false, failLearnings = false } = {}) {
  return stubCommand(
    directory,
    'operator-decisions',
    `import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + '\\n');
if (args[0] === 'rules') {
  if (${failRules}) {
    console.error('inbox unavailable token=supersecret-rules');
    process.exit(1);
  }
  console.log(JSON.stringify({
    version: 3,
    rules: [{ id: 'r1', class: 'failure.aloop.stall', choice: 'a', mode: 'shadow', expires: '2030-01-01T00:00:00Z' }],
    predictions: [],
    report: {},
  }));
  process.exit(0);
}
if (args[0] === 'learnings') {
  if (${failLearnings}) {
    console.error('learnings unavailable');
    process.exit(1);
  }
  console.log('# Operator learnings\\n\\nResume after restoring the tool. api_key=supersecret-learning');
  process.exit(0);
}
process.exit(2);
`,
  );
}

async function readSpool(path) {
  const text = await readFile(path, 'utf8');
  return text
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function runQuietly(fn) {
  const original = console.log;
  const originalExitCode = process.exitCode;
  console.log = () => {};
  try {
    return await fn();
  } finally {
    process.exitCode = originalExitCode;
    console.log = original;
  }
}

test('decision hook config is opt-in and incident keys are stable across restarts', () => {
  assert.equal(normalizeDecisionHookConfig(undefined), null);
  assert.equal(normalizeDecisionHookConfig(false), null);
  assert.equal(normalizeDecisionHookConfig({ enabled: false, spool: '/tmp/x' }), null);
  assert.throws(() => normalizeDecisionHookConfig({ unknown: true }), /unknown key/);
  assert.throws(() => normalizeDecisionHookConfig({ timeoutMs: 0 }), /positive integer/);
  const hook = normalizeDecisionHookConfig({ repo: 'demo', spool: 'state/incidents.jsonl' }, { repoRoot: '/repo' });
  assert.equal(hook.spool, resolve('/repo', 'state/incidents.jsonl'));
  assert.equal(hook.bin, 'operator-decisions');
  assert.equal(hook.repo, 'demo');
  assert.equal(
    hashConfig({ decisionHook: null }),
    hashConfig({ decisionHook: hook }),
    'hook config is not run identity',
  );

  assert.deepEqual(parseBlockedLines('ok\n**BLOCKED:** no\nBLOCKED: task: conflicting rule\n'), [
    { category: 'task', line: 'BLOCKED: task: conflicting rule' },
  ]);
  assert.deepEqual(
    parseBlockedLines('- 2026-12-26: BLOCKED: task: dated task note\n2026-12-26 — BLOCKED: environment: disk'),
    [
      { category: 'task', line: 'BLOCKED: task: dated task note' },
      { category: 'environment', line: 'BLOCKED: environment: disk' },
    ],
  );
  assert.equal(incidentKey({ repo: 'aloop', run: 'run-a', phase: 'gate', attempt: 2 }), 'aloop:aloop:run-a:gate:2');
  assert.equal(
    incidentKey({ repo: 'aloop', run: 'run-a', phase: 'gate', attempt: 2 }),
    incidentKey({ repo: 'aloop', run: 'run-a', phase: 'gate', attempt: 2 }),
  );
});

test('disabled decision hook makes no external calls and writes nothing', async () => {
  const binDir = await mkdtemp(join(tmpdir(), 'loop-decision-bin-'));
  const marker = join(binDir, 'called');
  const spool = join(binDir, 'incidents.jsonl');
  await stubCommand(
    binDir,
    'operator-decisions',
    `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'called');`,
  );
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: [process.execPath, '-e', "console.error('gate failed'); process.exit(1)"] }],
  phases: ['gate'],
  worktrees: false,
  decisionHook: ${JSON.stringify({ enabled: false, spool })},
};`,
  });
  const originalPath = process.env.PATH;
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  let summary;
  try {
    summary = await runQuietly(() => runLoop({ args: { taskFile: workItem, cwd: root, yes: true, quiet: true } }));
  } finally {
    process.env.PATH = originalPath;
  }
  assert.equal(summary.stalled.phase, 'gate');
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  await assert.rejects(readFile(spool), { code: 'ENOENT' });
});

test('dry runs make no decision hook calls and write no spool', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'loop-decision-dry-'));
  const spool = join(parent, 'incidents.jsonl');
  const marker = join(parent, 'called');
  const binDir = join(parent, 'bin');
  await mkdir(binDir);
  await stubCommand(
    binDir,
    'operator-decisions',
    `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'called');`,
  );
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: [process.execPath, '-e', "console.error('gate failed'); process.exit(1)"] }],
  phases: ['gate'],
  worktrees: false,
  decisionHook: ${JSON.stringify({ spool, bin: join(binDir, 'operator-decisions'), timeoutMs: 5000, repo: 'demo-repo' })},
};`,
  });
  await runQuietly(() => runLoop({ args: { taskFile: workItem, cwd: root, yes: true, quiet: true, dryRun: true } }));
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  await assert.rejects(readFile(spool), { code: 'ENOENT' });
});

test('gate stalls append one redacted incident with consultation and attempt-bound choices', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'loop-decision-'));
  const spool = join(parent, 'state', 'incidents.jsonl');
  const stubLog = join(parent, 'calls.jsonl');
  const binDir = join(parent, 'bin');
  await mkdir(binDir);
  const stub = await decisionStub(binDir, stubLog);
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: [process.execPath, '-e', "console.error('gate failed token=supersecret-log'); process.exit(1)"] }],
  phases: ['gate'],
  worktrees: false,
  decisionHook: ${JSON.stringify({ spool, bin: stub, timeoutMs: 5000, repo: 'demo-repo' })},
};`,
  });

  const summary = await runQuietly(() => runLoop({ args: { taskFile: workItem, cwd: root, yes: true, quiet: true } }));
  assert.equal(summary.stalled.phase, 'gate');
  const events = await readSpool(spool);
  assert.equal(events.length, 1);
  const [event] = events;
  assert.equal(event.schemaVersion, 1);
  assert.equal(event.type, 'incident');
  assert.equal(event.producer, 'aloop');
  assert.equal(event.repo, 'demo-repo');
  assert.equal(event.run, 'ss-demo-feature');
  assert.equal(event.phase, 'gate');
  assert.equal(event.attempt, 1);
  assert.match(event.revision, /^[0-9a-f]{40}$/);
  assert.equal(event.kind, 'stall');
  assert.equal(event.class, 'failure.aloop.stall');
  assert.equal(event.key, incidentKey({ repo: 'demo-repo', run: 'ss-demo-feature', phase: 'gate', attempt: 1 }));
  assert.deepEqual(
    event.choices.map((choice) => [choice.id, choice.action.type, choice.recommended]),
    [
      ['a', 'resume-run', true],
      ['b', 'abandon-run', false],
    ],
  );
  for (const choice of event.choices) {
    assert.equal(choice.action.repo, 'demo-repo');
    assert.equal(choice.action.run, 'ss-demo-feature');
    assert.equal(choice.action.phase, 'gate');
    assert.equal(choice.action.attempt, 1);
    assert.equal(choice.action.revision, event.revision);
  }
  assert.ok(event.evidence.some((item) => item.kind === 'log' && item.text.includes('gate failed')));
  assert.equal(event.consulted.rules.ok, true);
  assert.equal(event.consulted.rules.version, 3);
  assert.equal(event.consulted.rules.matching[0].id, 'r1');
  assert.equal(event.consulted.learnings.ok, true);
  assert.match(event.consulted.learnings.markdown, /Operator learnings/);
  const serialized = JSON.stringify(event);
  assert.ok(!serialized.includes('supersecret-log'));
  assert.ok(!serialized.includes('supersecret-rules'));
  assert.ok(!serialized.includes('supersecret-learning'));
  const calls = await readSpool(stubLog);
  assert.deepEqual(calls, [['rules', '--json'], ['learnings']]);
});

test('a BLOCKED task line classifies a gate dead end as ambiguity', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'loop-decision-ambig-'));
  const spool = join(parent, 'incidents.jsonl');
  const stub = await decisionStub(await mkdtemp(join(tmpdir(), 'loop-decision-bin-')), join(parent, 'calls.jsonl'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: [process.execPath, '-e', 'process.exit(1)'] }],
  phases: ['gate'],
  worktrees: false,
  decisionHook: ${JSON.stringify({ spool, bin: stub, timeoutMs: 5000, repo: 'demo-repo' })},
};`,
  });
  await appendFile(workItem, '\n## Changelog\n\n- 2026-12-26: BLOCKED: task: the task contradicts the gate\n');

  const summary = await runQuietly(() => runLoop({ args: { taskFile: workItem, cwd: root, yes: true, quiet: true } }));
  assert.equal(summary.stalled.phase, 'gate');
  const [event] = await readSpool(spool);
  assert.equal(event.kind, 'ambiguity');
  assert.equal(event.class, 'failure.aloop.ambiguity');
  assert.equal(event.blockedCategory, 'task');
  assert.ok(event.evidence.some((item) => item.kind === 'blocked' && item.text.includes('BLOCKED: task:')));
});

test('an unavailable inbox still spools the failure and preserves the original error', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'loop-decision-outage-'));
  const spool = join(parent, 'incidents.jsonl');
  const binDir = join(parent, 'bin');
  await mkdir(binDir);
  const stub = await decisionStub(binDir, join(parent, 'calls.jsonl'), { failRules: true, failLearnings: true });
  const failing = `console.error('engine boom token=supersecret-engine'); process.exit(7);`;
  const { root, workItem } = await repoFixture({
    config: `export default {
  adapters: { failer: { command() { return { command: process.execPath, args: ['-e', ${JSON.stringify(failing)}] }; } } },
  engines: { default: 'failer' },
  phases: ['implement'],
  worktrees: false,
  decisionHook: ${JSON.stringify({ spool, bin: stub, timeoutMs: 5000, repo: 'demo-repo' })},
};`,
  });
  await assert.rejects(
    runQuietly(() => runLoop({ args: { taskFile: workItem, cwd: root, yes: true, quiet: true } })),
    (error) => {
      const failure = /** @type {any} */ (error);
      assert.equal(failure.code, 7);
      assert.ok(!/inbox unavailable/.test(failure.message));
      return true;
    },
  );
  const [event] = await readSpool(spool);
  assert.equal(event.kind, 'failure');
  assert.equal(event.class, 'failure.aloop.failure');
  assert.equal(event.consulted.rules.ok, false);
  assert.equal(event.consulted.learnings.ok, false);
  assert.ok(!JSON.stringify(event).includes('supersecret'));
});

test('early worktree preparation failures are spooled', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'loop-decision-early-'));
  const spool = join(parent, 'incidents.jsonl');
  const binDir = join(parent, 'bin');
  await mkdir(binDir);
  const stub = await decisionStub(binDir, join(parent, 'calls.jsonl'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  remote: 'missing-remote',
  phases: ['gate'],
  gate: ['git --version'],
  worktrees: false,
  decisionHook: ${JSON.stringify({ spool, bin: stub, timeoutMs: 5000, repo: 'demo-repo' })},
};`,
  });
  await assert.rejects(
    runQuietly(() => runLoop({ args: { taskFile: workItem, cwd: root, yes: true, quiet: true } })),
    /missing-remote/,
  );
  const events = await readSpool(spool);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'incident');
  assert.equal(events[0].kind, 'failure');
  assert.match(events[0].reason, /missing-remote/);
  assert.ok(events[0].evidence.some((item) => item.kind === 'error'));
});

test('an unwritable spool never masks the original run failure', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'loop-decision-unwritable-'));
  const blocked = join(parent, 'blocked');
  await writeFile(blocked, 'not a directory\n');
  const stub = await decisionStub(await mkdtemp(join(tmpdir(), 'loop-decision-bin-')), join(parent, 'calls.jsonl'));
  const failing = `process.exit(5);`;
  const { root, workItem } = await repoFixture({
    config: `export default {
  adapters: { failer: { command() { return { command: process.execPath, args: ['-e', ${JSON.stringify(failing)}] }; } } },
  engines: { default: 'failer' },
  phases: ['implement'],
  worktrees: false,
  decisionHook: ${JSON.stringify({ spool: join(blocked, 'incidents.jsonl'), bin: stub, timeoutMs: 5000, repo: 'demo-repo' })},
};`,
  });
  await assert.rejects(
    runQuietly(() => runLoop({ args: { taskFile: workItem, cwd: root, yes: true, quiet: true } })),
    (error) => /** @type {any} */ (error).code === 5,
  );
});

test('the CLI exit status survives an unavailable decision inbox', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'loop-decision-cli-'));
  const spool = join(parent, 'incidents.jsonl');
  const binDir = join(parent, 'bin');
  await mkdir(binDir);
  const stub = await decisionStub(binDir, join(parent, 'calls.jsonl'), { failRules: true, failLearnings: true });
  const failing = `console.error('engine boom'); process.exit(7);`;
  const { root, workItem } = await repoFixture({
    config: `export default {
  adapters: { failer: { command() { return { command: process.execPath, args: ['-e', ${JSON.stringify(failing)}] }; } } },
  engines: { default: 'failer' },
  phases: ['implement'],
  worktrees: false,
  decisionHook: ${JSON.stringify({ spool, bin: stub, timeoutMs: 5000, repo: 'demo-repo' })},
};`,
  });
  let failure;
  try {
    await exec(process.execPath, [cli, '--task-file', workItem, '--name', 'ss-demo-feature', '--yes', '--quiet'], {
      cwd: root,
    });
  } catch (error) {
    failure = error;
  }
  assert.equal(failure?.code, 1, 'the CLI keeps its failure exit status');
  assert.match(`${failure.stdout ?? ''}\n${failure.stderr ?? ''}`, /engine boom|stalled/i);
  assert.equal((await readSpool(spool)).length, 1);
});

test('duplicate events are idempotent and a successful resume resolves the open incident', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'loop-decision-recovery-'));
  const spool = join(parent, 'incidents.jsonl');
  const stub = await decisionStub(await mkdtemp(join(tmpdir(), 'loop-decision-bin-')), join(parent, 'calls.jsonl'));
  const attemptPath = join(parent, 'attempt');
  const agentScript = `
const fs = require('node:fs');
const attempts = fs.existsSync(${JSON.stringify(attemptPath)}) ? Number(fs.readFileSync(${JSON.stringify(attemptPath)}, 'utf8')) + 1 : 1;
fs.writeFileSync(${JSON.stringify(attemptPath)}, String(attempts));
if (attempts === 1) { console.error('first attempt failed'); process.exit(1); }
fs.writeFileSync('recovered.txt', 'done\\n');
require('node:child_process').execFileSync('git', ['add', 'recovered.txt']);
require('node:child_process').execFileSync('git', ['commit', '-m', 'feat: recover']);
`;
  const { root, workItem } = await repoFixture({
    config: `export default {
  adapters: { flaky: { command() { return { command: process.execPath, args: ['-e', ${JSON.stringify(agentScript)}] }; } } },
  engines: { default: 'flaky' },
  phases: ['implement'],
  worktrees: false,
  decisionHook: ${JSON.stringify({ spool, bin: stub, timeoutMs: 5000, repo: 'demo-repo' })},
};`,
  });
  await assert.rejects(runQuietly(() => runLoop({ args: { taskFile: workItem, cwd: root, yes: true, quiet: true } })));
  const first = await readSpool(spool);
  assert.equal(first.length, 1);
  assert.equal(first[0].type, 'incident');

  // A second emit of the same attempt (for example a duplicate watchdog
  // event) leaves one incident record.
  const state = await RunState.open(join(root, '.loop/runs'), 'ss-demo-feature', {}, { resume: true, lock: false });
  const runtime = {
    config: { decisionHook: normalizeDecisionHookConfig({ spool, bin: stub, timeoutMs: 5000, repo: 'demo-repo' }) },
    state,
  };
  const duplicate = await recordRunIncident(runtime, {
    phase: 'implement',
    attempt: 1,
    revision: first[0].revision,
    reason: first[0].reason,
    kind: 'failure',
    error: { message: first[0].reason },
  });
  assert.equal(duplicate.recorded, false);
  assert.equal(duplicate.duplicate, true);
  assert.equal((await readSpool(spool)).length, 1);

  // Restart via a normal resume; success closes the incident but preserves it.
  const recovered = await runQuietly(() =>
    runLoop({ args: { taskFile: workItem, cwd: root, resume: true, yes: true, quiet: true } }),
  );
  assert.equal(recovered.stalled, null);
  const after = await readSpool(spool);
  assert.equal(after.length, 2);
  assert.equal(after[0].type, 'incident');
  assert.equal(after[1].type, 'resolution');
  assert.equal(after[1].key, first[0].key);
  assert.equal(after[1].outcome, 'resolved');
  assert.equal((await recordRunResolution(runtime, { outcome: 'resolved', reason: 'again' })).recorded, false);
});

test('fresh runs reusing a slug get distinct incident and resolution ids', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'loop-decision-incarnations-'));
  const spool = join(parent, 'incidents.jsonl');
  const stub = await decisionStub(await mkdtemp(join(tmpdir(), 'loop-decision-bin-')), join(parent, 'calls.jsonl'));
  const hook = normalizeDecisionHookConfig({ spool, bin: stub, timeoutMs: 5000, repo: 'demo-repo' });
  const root = await mkdtemp(join(tmpdir(), 'loop-decision-repo-'));
  const makeRuntime = async (runId, suffix) => {
    const state = await RunState.open(
      join(root, `.loop-${suffix}`),
      'ss-demo-feature',
      { runId, name: 'ss-demo-feature', branch: 'feat/ss-demo-feature', repoRoot: root },
      { lock: false },
    );
    return { config: { decisionHook: hook }, state };
  };
  const first = await makeRuntime('run-one', 'one');
  const second = await makeRuntime('run-two', 'two');
  const details = { phase: 'gate', attempt: 1, revision: 'a'.repeat(40), kind: 'stall', reason: 'same slug' };

  const firstIncident = await recordRunIncident(first, details);
  assert.equal(firstIncident.recorded, true);
  assert.equal((await recordRunResolution(first, { outcome: 'resolved', reason: 'run completed' })).recorded, true);

  const secondIncident = await recordRunIncident(second, details);
  assert.equal(secondIncident.recorded, true);
  assert.equal(secondIncident.duplicate, false);
  assert.notEqual(secondIncident.event.id, firstIncident.event.id);
  const secondResolution = await recordRunResolution(second, { outcome: 'resolved', reason: 'run completed' });
  assert.equal(secondResolution.recorded, true);
  const events = await readSpool(spool);
  assert.equal(events.length, 4);
  assert.equal(new Set(events.map((event) => event.id)).size, 4);
  assert.equal(events[3].type, 'resolution');
  assert.equal(events[3].runId, 'run-two');
});

test('a truncated spool tail is separated and concurrent duplicates append once', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'loop-decision-truncated-'));
  const spool = join(parent, 'incidents.jsonl');
  await writeFile(spool, '{"schemaVersion":1,"type":"incident","id":"trunc');
  const stub = await decisionStub(await mkdtemp(join(tmpdir(), 'loop-decision-bin-')), join(parent, 'calls.jsonl'));
  const hook = normalizeDecisionHookConfig({ spool, bin: stub, timeoutMs: 5000, repo: 'demo-repo' });
  const state = await RunState.open(
    join(parent, '.loop/runs'),
    'ss-demo-feature',
    { runId: 'run-trunc', name: 'ss-demo-feature', repoRoot: parent },
    { lock: false },
  );
  const runtime = { config: { decisionHook: hook }, state };
  const details = {
    phase: 'gate',
    attempt: 1,
    revision: 'b'.repeat(40),
    kind: 'failure',
    reason: 'after crash',
    error: { message: 'after crash' },
  };
  const recovered = await recordRunIncident(runtime, details);
  assert.equal(recovered.recorded, true);
  const [left, right] = await Promise.all([
    recordRunIncident(runtime, { ...details, attempt: 2 }),
    recordRunIncident(runtime, { ...details, attempt: 2 }),
  ]);
  assert.equal(Number(left.recorded) + Number(right.recorded), 1);
  const text = await readFile(spool, 'utf8');
  assert.match(text, /"id":"trunc\n\{/);
  const lines = text.split(/\r?\n/).filter(Boolean);
  assert.equal(lines.length, 3);
  assert.doesNotThrow(() => JSON.parse(lines[1]));
  assert.doesNotThrow(() => JSON.parse(lines[2]));
});

test('cancelling a run abandons its open incidents through run control', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'loop-decision-cancel-'));
  const spool = join(parent, 'incidents.jsonl');
  const stub = await decisionStub(await mkdtemp(join(tmpdir(), 'loop-decision-bin-')), join(parent, 'calls.jsonl'));
  const { root } = await repoFixture({
    config: `export default { gate: ['git --version'], worktrees: false,
      decisionHook: ${JSON.stringify({ spool, bin: stub, timeoutMs: 5000, repo: 'demo-repo' })},
    };`,
  });
  const state = await RunState.open(
    join(root, '.loop/runs'),
    'ss-demo-feature',
    { name: 'ss-demo-feature', branch: 'feat/ss-demo-feature', repoRoot: root, status: 'running' },
    { lock: false },
  );
  await state.record({ status: 'running', name: 'ss-demo-feature', repoRoot: root });
  const runtime = {
    config: { decisionHook: normalizeDecisionHookConfig({ spool, bin: stub, timeoutMs: 5000, repo: 'demo-repo' }) },
    state,
  };
  const recorded = await recordRunIncident(runtime, {
    phase: 'implement',
    attempt: 1,
    revision: 'a'.repeat(40),
    reason: 'stalled before cancel',
    kind: 'stall',
  });
  assert.equal(recorded.recorded, true);
  await cancelRun('ss-demo-feature', { cwd: root });
  const events = await readSpool(spool);
  assert.equal(events.length, 2);
  assert.equal(events[1].type, 'resolution');
  assert.equal(events[1].key, recorded.event.key);
  assert.equal(events[1].outcome, 'abandoned');
});

test('cancel logs a decision hook warning when its resolution cannot be written', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'loop-decision-cancel-unwritable-'));
  const spool = join(parent, 'blocked-as-directory');
  await mkdir(spool);
  const stub = await decisionStub(await mkdtemp(join(tmpdir(), 'loop-decision-bin-')), join(parent, 'calls.jsonl'));
  const { root } = await repoFixture({
    config: `export default { gate: ['git --version'], worktrees: false,
      decisionHook: ${JSON.stringify({ spool, bin: stub, timeoutMs: 5000, repo: 'demo-repo' })},
    };`,
  });
  const state = await RunState.open(
    join(root, '.loop/runs'),
    'ss-demo-feature',
    { name: 'ss-demo-feature', branch: 'feat/ss-demo-feature', repoRoot: root, status: 'running' },
    { lock: false },
  );
  await state.record({ status: 'running', name: 'ss-demo-feature', repoRoot: root });
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...parts) => warnings.push(parts.join(' '));
  try {
    const result = await cancelRun('ss-demo-feature', { cwd: root });
    assert.equal(result.status, 'cancelled');
  } finally {
    console.warn = originalWarn;
  }
  assert.ok(warnings.some((message) => /decision hook:/.test(message)));
});
