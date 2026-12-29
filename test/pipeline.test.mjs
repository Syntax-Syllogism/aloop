import './fast-process-identity.mjs';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runLoop } from '../src/pipeline.mjs';
import { repoFixture } from './loop-fixtures.mjs';

function networkLossConfig(worktreeRoot, { reviewFails = false } = {}) {
  const script = `
const { writeFileSync } = require('node:fs');
const prompt = process.argv[1];
if (prompt.includes('Machine-readable verdict')) {
  if (${reviewFails}) {
    console.error('npm error network');
    process.exit(1);
  }
  const verdictPath = prompt.slice(prompt.indexOf('write this JSON to')).split(String.fromCharCode(96))[1];
  writeFileSync(verdictPath, JSON.stringify({ verdict: 'CHANGES_REQUESTED', blocking: [{ file: 'src/a.mjs', line: 1, issue: 'fix it' }] }));
} else {
  console.error('npm error network');
  process.exit(1);
}
`;
  return `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['gate', 'review', 'address'],
  worktrees: false,
  adapters: {
    fake: {
      command({ prompt }) {
        return { command: process.execPath, args: ['-e', ${JSON.stringify(script)}, prompt] };
      },
    },
  },
  engines: { default: 'fake' },
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`;
}

async function stdinFixture() {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  return repoFixture({
    config: `export default {
  gate: [{ argv: ['git', '--version'] }],
  phases: ['gate'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
}

async function withStdin(stdin, operation) {
  const original = process.stdin;
  Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });
  try {
    return await operation();
  } finally {
    Object.defineProperty(process, 'stdin', { value: original, configurable: true });
  }
}

test('a stdio task is read from string chunks on stdin and materialized in the run directory', async () => {
  const { root } = await stdinFixture();
  const stdin = Readable.from(['string task\n']);
  stdin.isTTY = false;
  const summary = await withStdin(stdin, () =>
    runLoop({ args: { taskFile: '-', name: 'string-stdin', cwd: root, yes: true, phases: ['gate'] } }),
  );
  const taskFile = join(summary.runDir, 'task.md');
  assert.equal(summary.stalled, null);
  assert.equal(summary.taskFile, taskFile);
  assert.equal(await readFile(taskFile, 'utf8'), 'string task\n');
});

test('a stdio task accepts Buffer chunks from stdin', async () => {
  const { root } = await stdinFixture();
  const stdin = Readable.from([Buffer.from('buffered task\n', 'utf8')]);
  stdin.isTTY = false;
  const summary = await withStdin(stdin, () =>
    runLoop({ args: { taskFile: '-', name: 'buffer-stdin', cwd: root, yes: true, phases: ['gate'] } }),
  );
  const taskFile = join(summary.runDir, 'task.md');
  assert.equal(summary.stalled, null);
  assert.equal(summary.taskFile, taskFile);
  assert.equal(await readFile(taskFile, 'utf8'), 'buffered task\n');
});

test('a TTY stdin supplies no stdio task', async () => {
  const { root } = await stdinFixture();
  const stdin = Readable.from(['ignored\n']);
  stdin.isTTY = true;
  await assert.rejects(
    withStdin(stdin, () =>
      runLoop({ args: { taskFile: '-', name: 'tty-stdin', cwd: root, yes: true, phases: ['gate'] } }),
    ),
    (error) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'no data on stdin for --task-file -');
      return true;
    },
  );
});

test('a network failure in a review repair child resumes from its parent review phase', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root } = await repoFixture({ config: networkLossConfig(worktreeRoot) });
  await assert.rejects(
    runLoop({
      args: { task: 'Do the thing.', name: 'address-loss', cwd: root, yes: true, quiet: true, heartbeatMinutes: 0 },
    }),
    (error) => {
      assert.ok(error instanceof Error);
      assert.equal(
        error.message,
        'address failed: network connection lost (fake: npm error network). Check the connection, then resume with: aloop --resume --name address-loss --from review',
      );
      return true;
    },
  );
});

test('a network failure in a later root phase resumes from that phase', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root } = await repoFixture({ config: networkLossConfig(worktreeRoot, { reviewFails: true }) });
  await assert.rejects(
    runLoop({
      args: { task: 'Do the thing.', name: 'review-loss', cwd: root, yes: true, quiet: true, heartbeatMinutes: 0 },
    }),
    (error) => {
      assert.ok(error instanceof Error);
      assert.equal(
        error.message,
        'review failed: network connection lost (fake: npm error network). Check the connection, then resume with: aloop --resume --name review-loss --from review',
      );
      return true;
    },
  );
});
