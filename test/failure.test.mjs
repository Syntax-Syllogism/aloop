import './fast-process-identity.mjs';
import { stubCommand } from './stub-command.mjs';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runOperationalCommand } from '../bin/loop.mjs';
import { createJsonlRenderer, renderClaudeEvent } from '../src/adapters.mjs';
import {
  boundedText,
  buildEngineFailure,
  formatEngineFailure,
  redactSecrets,
  stderrTail,
  summarizeClaudeResult,
  autoModeUncheckedOnly,
} from '../src/failure.mjs';
import { runLoop } from '../src/pipeline.mjs';

const run = promisify(execFile);

const resultEvent = {
  type: 'result',
  subtype: 'success',
  is_error: true,
  num_turns: 15,
  result: 'x'.repeat(900),
  terminal_reason: 'completed',
  permission_denials: [
    { tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: 'echo $SECRET_TOKEN=abc123456789' } },
    { tool_name: 'Bash', tool_use_id: 't2', tool_input: {} },
    { tool_name: 'Edit', tool_use_id: 't3', tool_input: {} },
  ],
  errors: ['first', { message: 'second' }, 'third', 'fourth', 'fifth', 'sixth'],
};

test('summarizeClaudeResult keeps the cause but bounds and strips detail', () => {
  const detail = summarizeClaudeResult(resultEvent);
  assert.equal(detail.subtype, 'success');
  assert.equal(detail.isError, true);
  assert.equal(detail.numTurns, 15);
  assert.equal(detail.terminalReason, 'completed');
  assert.equal(detail.result.length, 500);
  assert.deepEqual(detail.permissionDenials, { count: 3, tools: ['Bash', 'Edit'] });
  assert.deepEqual(detail.errors, ['first', 'second', 'third', 'fourth', 'fifth']);
  assert.ok(!JSON.stringify(detail).includes('abc123456789'), 'tool inputs are never stored');
  assert.equal(summarizeClaudeResult({ type: 'assistant' }), null);
  assert.deepEqual(summarizeClaudeResult({ type: 'result' }), {});
});

test('the jsonl renderer keeps the final result event for a failure record', () => {
  const renderer = createJsonlRenderer(renderClaudeEvent, { summarizeResult: summarizeClaudeResult });
  assert.equal(renderer.failure(), null);
  renderer.write(`${JSON.stringify({ type: 'system', subtype: 'init' })}\n${JSON.stringify(resultEvent)}\n`);
  assert.equal(renderer.failure().permissionDenials.count, 3);
  assert.equal(createJsonlRenderer(renderClaudeEvent).failure(), null, 'opt-in only');
});

test('redactSecrets scrubs credential-shaped text', () => {
  const text = [
    'ANTHROPIC_API_KEY=sk-ant-abcdefghijklmnopqrstuvwx',
    'Authorization: Bearer abcdefghijklmnop12345',
    'token ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    'clone https://user:hunter2@example.com/repo.git',
    'plain text stays',
  ].join('\n');
  const out = redactSecrets(text);
  for (const leaked of ['sk-ant-abcdef', 'abcdefghijklmnop12345', 'ghp_abcdef', 'hunter2'])
    assert.ok(!out.includes(leaked), `${leaked} leaked in ${out}`);
  assert.ok(out.includes('plain text stays'));
  assert.equal(boundedText('a'.repeat(20), 10), `${'a'.repeat(9)}…`);
});

test('stderrTail keeps the last lines within the byte cap', () => {
  const lines = Array.from({ length: 50 }, (_, index) => `line ${index}`).join('\n');
  const tail = stderrTail(lines).split('\n');
  assert.equal(tail.length, 20);
  assert.equal(tail.at(-1), 'line 49');
  assert.ok(stderrTail('y'.repeat(10000)).length <= 2049);
  assert.equal(buildEngineFailure(null, ''), null);
  assert.deepEqual(buildEngineFailure(null, 'boom\n'), { stderrTail: 'boom' });
});

test('formatEngineFailure renders one compact cause line', () => {
  const entry = {
    engine: { name: 'claude' },
    failure: { code: 1, timedOut: false, engine: summarizeClaudeResult(resultEvent) },
  };
  assert.equal(
    formatEngineFailure(entry),
    'claude exited 1: is_error, subtype=success, terminal_reason=completed, 3 permission denials (Bash, Edit), 5 errors',
  );
  assert.equal(
    formatEngineFailure({
      engine: { name: 'codex' },
      failure: { code: 2, engine: { stderrTail: 'one\nunauthorized' } },
    }),
    'codex exited 2: unauthorized',
  );
  assert.equal(formatEngineFailure({ failure: { code: 1 } }), null);
});

test('a failed claude phase records why it failed and status and inspect show it', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'loop-failure-'));
  const root = join(parent, 'repo');
  await mkdir(root);
  const git = (...args) => run('git', args, { cwd: root });
  await git('init', '--initial-branch=master');
  await git('config', 'user.email', 'loop@example.com');
  await git('config', 'user.name', 'Loop Test');
  await writeFile(join(root, 'README.md'), '# fixture\n');
  await git('add', '.');
  await git('commit', '-m', 'chore: init');
  await writeFile(
    join(root, 'loop.config.mjs'),
    `export default { gate: ['git --version'], worktreeRoot: ${JSON.stringify(join(parent, 'trees'))}, phases: ['implement'] };\n`,
  );
  await writeFile(join(root, '.git', 'info', 'exclude'), '/.loop/runs/\n/loop.config.mjs\n');
  const taskFile = join(parent, 'ss-demo.md');
  await writeFile(taskFile, '# Demo\n');

  const binDir = join(parent, 'bin');
  await mkdir(binDir);
  await stubCommand(
    binDir,
    'claude',
    `const args = process.argv.slice(2);
if (args[0] === '--version') process.exit(0);
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(${JSON.stringify(JSON.stringify(resultEvent))});
  console.error('warn: token=supersecretvalue1234 rejected');
  process.exit(1);
});
`,
  );

  const originalPath = process.env.PATH;
  const originalLog = console.log;
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  console.log = () => {};
  try {
    await assert.rejects(runLoop({ args: { taskFile, cwd: root, name: 'ss-demo', yes: true, quiet: true } }));
  } finally {
    process.env.PATH = originalPath;
    console.log = originalLog;
  }

  const manifest = JSON.parse(await readFile(join(root, '.loop/runs/ss-demo/manifest.json'), 'utf8'));
  const entry = manifest.phases.find((phase) => phase.status === 'stalled');
  assert.equal(entry.failure.code, 1);
  assert.equal(entry.failure.engine.permissionDenials.count, 3);
  assert.equal(entry.failure.engine.result.length, 500);
  assert.match(entry.failure.engine.stderrTail, /token=\[redacted\]/);
  assert.ok(!JSON.stringify(entry).includes('supersecretvalue1234'));

  for (const command of ['status', 'inspect']) {
    const display = [];
    await runOperationalCommand(
      { command, runName: 'ss-demo' },
      { cwd: root, output: { log: (line) => display.push(line) } },
    );
    assert.ok(
      display.some((line) => line.startsWith('cause    : claude exited 1: is_error, subtype=success')),
      `${command}: ${display.join('\n')}`,
    );
  }
});

test('summarizeClaudeResult flags results whose only errors are auto mode unchecked actions', () => {
  const unchecked =
    'Auto mode could not check some actions Claude tried, so they did not run: Bash. [auto_mode_unchecked]';
  const completed = { type: 'result', subtype: 'success', is_error: true, terminal_reason: 'completed' };
  assert.equal(autoModeUncheckedOnly(summarizeClaudeResult({ ...completed, errors: [unchecked] })), true);
  assert.equal(autoModeUncheckedOnly(summarizeClaudeResult({ ...completed, errors: [unchecked, 'other'] })), false);
  assert.equal(autoModeUncheckedOnly(summarizeClaudeResult({ ...completed, errors: [] })), false);
  assert.equal(
    autoModeUncheckedOnly(summarizeClaudeResult({ ...completed, terminal_reason: 'max_turns', errors: [unchecked] })),
    false,
  );
  assert.equal(
    autoModeUncheckedOnly(
      summarizeClaudeResult({ ...completed, subtype: 'error_during_execution', errors: [unchecked] }),
    ),
    false,
  );
});

test('a claude exit 1 caused only by auto mode unchecked actions continues with a warning', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'loop-unchecked-'));
  const root = join(parent, 'repo');
  await mkdir(root);
  const git = (...args) => run('git', args, { cwd: root });
  await git('init', '--initial-branch=master');
  await git('config', 'user.email', 'loop@example.com');
  await git('config', 'user.name', 'Loop Test');
  await writeFile(join(root, 'README.md'), '# fixture\n');
  await git('add', '.');
  await git('commit', '-m', 'chore: init');
  await writeFile(
    join(root, 'loop.config.mjs'),
    `export default { gate: ['git --version'], worktreeRoot: ${JSON.stringify(join(parent, 'trees'))}, phases: ['implement'] };\n`,
  );
  await writeFile(join(root, '.git', 'info', 'exclude'), '/.loop/runs/\n/loop.config.mjs\n');
  const taskFile = join(parent, 'ss-unchecked.md');
  await writeFile(taskFile, '# Demo\n');
  const event = {
    type: 'result',
    subtype: 'success',
    is_error: true,
    terminal_reason: 'completed',
    permission_denials: [{ tool_name: 'Bash', tool_use_id: 't1', tool_input: {} }],
    errors: ['Auto mode could not check some actions Claude tried, so they did not run: Bash. [auto_mode_unchecked]'],
  };
  const binDir = join(parent, 'bin');
  await mkdir(binDir);
  await stubCommand(
    binDir,
    'claude',
    `const args = process.argv.slice(2);
if (args[0] === '--version') process.exit(0);
process.stdin.resume();
process.stdin.on('end', async () => {
  const { execFileSync } = await import('node:child_process');
  const { writeFileSync } = await import('node:fs');
  writeFileSync('change.txt', 'change\\n');
  execFileSync('git', ['add', 'change.txt']);
  execFileSync('git', ['commit', '-q', '-m', 'feat: change']);
  console.log(${JSON.stringify(JSON.stringify(event))});
  process.exit(1);
});
`,
  );

  const originalPath = process.env.PATH;
  const originalLog = console.log;
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  console.log = () => {};
  try {
    await runLoop({ args: { taskFile, cwd: root, name: 'ss-unchecked', yes: true, quiet: true } });
  } finally {
    process.env.PATH = originalPath;
    console.log = originalLog;
  }

  const manifest = JSON.parse(await readFile(join(root, '.loop/runs/ss-unchecked/manifest.json'), 'utf8'));
  const entry = manifest.phases.find((phase) => phase.phase === 'implement' || phase.name === 'implement');
  assert.notEqual(entry.status, 'stalled');
  assert.ok(!entry.failure);
  assert.deepEqual(entry.warnings, [{ code: 'auto-mode-unchecked' }]);
});
