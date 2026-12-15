import './fast-process-identity.mjs';
import { stubCommand } from './stub-command.mjs';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { publish } from '../src/publish.mjs';
import { runLoop } from '../src/pipeline.mjs';
import { APPROVED } from '../src/verdict.mjs';
import { git, repoFixture, openFixtureState, createBranchWithCommit } from './loop-fixtures.mjs';

test('a silent code phase that commits completes normally', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['implement'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  await stubCommand(
    binDir,
    'claude',
    `import { writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
if (process.argv[2] === '--version') process.exit(0);
writeFileSync('committed.txt', 'committed\\n');
execFileSync('git', ['add', 'committed.txt']);
execFileSync('git', ['commit', '-m', 'feat: silent implementation']);
`,
  );
  const originalPath = process.env.PATH;
  const original = console.log;
  console.log = () => {};
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    process.env.PATH = originalPath;
    console.log = original;
  }
  assert.equal(summary.stalled, null);
  assert.deepEqual(
    summary.phases.map((phase) => phase.name),
    ['implement'],
  );
  assert.equal(await git(summary.worktree, 'log', '-1', '--pretty=%s'), 'feat: silent implementation');
});

test('the runner commits successful dirty commit-producing writer phases', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  adapters: {
    writer: {
      runnerCommits: true,
      command() {
        return { command: process.execPath, args: ['-e', ${JSON.stringify("require('node:fs').writeFileSync('runner-commit.txt', 'written\\n');")} ] };
      },
    },
  },
  engines: { default: 'writer' },
  phases: [{ name: 'implement', kind: 'agent', prompt: 'implement', permissions: ['write-worktree'], postconditions: ['clean-tree', 'head-advanced'] }],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });

  const summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });

  assert.equal(summary.stalled, null);
  assert.equal(await git(summary.worktree, 'status', '--porcelain'), '');
  assert.equal(
    await git(summary.worktree, 'log', '-1', '--format=%s'),
    'chore(implement): commit successful agent changes',
  );
  const manifest = JSON.parse(await readFile(join(summary.runDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.phases[0].runnerCommit.message, 'chore(implement): commit successful agent changes');
  assert.match(manifest.phases[0].runnerCommit.sha, /^[0-9a-f]{40}$/);
  assert.equal(manifest.phases[0].outputSha, manifest.phases[0].runnerCommit.sha);
});

test('the runner never commits dirty changes from a failing writer phase', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  adapters: {
    writer: {
      runnerCommits: true,
      command() {
        return { command: process.execPath, args: ['-e', ${JSON.stringify("require('node:fs').writeFileSync('failed-writer.txt', 'written\\n'); process.exit(7);")} ] };
      },
    },
  },
  engines: { default: 'writer' },
  phases: [{ name: 'implement', kind: 'agent', prompt: 'implement', permissions: ['write-worktree'], postconditions: ['clean-tree', 'head-advanced'] }],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });

  await assert.rejects(runLoop({ args: { taskFile: workItem, cwd: root, yes: true } }), /Command failed:/);

  const worktrees = (await git(root, 'worktree', 'list', '--porcelain'))
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length));
  const statuses = await Promise.all(
    worktrees.map(async (worktree) => [worktree, await git(worktree, 'status', '--porcelain')]),
  );
  const failedWorktree = statuses.find(([, status]) => status.includes('failed-writer.txt'));
  assert.ok(failedWorktree, 'the failed phase worktree remains available for diagnosis');
  assert.match(failedWorktree[1], /failed-writer\.txt/);
  const [runName] = await readdir(join(root, '.loop/runs'));
  const manifest = JSON.parse(await readFile(join(root, '.loop/runs', runName, 'manifest.json'), 'utf8'));
  assert.equal(manifest.phases[0].runnerCommit, undefined);
});

test('an address phase that commits its fix completes normally', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['review', 'address'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  await stubCommand(
    binDir,
    'claude',
    `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
if (process.argv[2] === '--version') process.exit(0);
const prompt = readFileSync(0, 'utf8');
if (prompt.includes('Machine-readable verdict')) {
  const approved = prompt.includes('round 2 of');
  writeFileSync(prompt.slice(prompt.indexOf('write this JSON to')).split(String.fromCharCode(96))[1], JSON.stringify(approved
    ? { verdict: 'APPROVED', blocking: [] }
    : { verdict: 'CHANGES_REQUESTED', blocking: [{ file: 'src/x.mjs', line: 1, issue: 'fix it' }] }));
} else {
  writeFileSync('fixed.txt', 'fixed\\n');
  execFileSync('git', ['add', 'fixed.txt']);
  execFileSync('git', ['commit', '-m', 'fix: address finding']);
}
`,
  );
  const originalPath = process.env.PATH;
  const original = console.log;
  console.log = () => {};
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    process.env.PATH = originalPath;
    console.log = original;
  }

  assert.equal(summary.stalled, null);
  assert.equal(await git(summary.worktree, 'log', '-1', '--pretty=%s'), 'fix: address finding');

  const snapshot = JSON.parse(await readFile(join(summary.runDir, 'snapshot.json'), 'utf8'));
  const manifest = JSON.parse(await readFile(join(summary.runDir, 'manifest.json'), 'utf8'));
  assert.deepEqual(snapshot.promptHashes, {
    source: 'manifest.json',
    selector: 'phases[*].promptHash',
  });
  const agentInvocations = manifest.phases.filter((entry) => entry.promptHash);
  assert.deepEqual(
    agentInvocations.map((entry) => entry.phase),
    ['review', 'address', 'review'],
  );
  assert.ok(agentInvocations.every((entry) => /^[a-f0-9]{64}$/.test(entry.promptHash)));
  assert.notEqual(
    agentInvocations[0].promptHash,
    agentInvocations[2].promptHash,
    'later review uses its actual round context',
  );
});

test('an address phase with a written rebuttal may complete without a commit', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['review', 'address'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  await stubCommand(
    binDir,
    'claude',
    `import { writeFileSync, readFileSync } from 'node:fs';
const prompt = process.argv.includes('--version') ? '' : readFileSync(0, 'utf8');
if (prompt.includes('Machine-readable verdict')) {
  const verdictPath = prompt.slice(prompt.indexOf('write this JSON to')).split(String.fromCharCode(96))[1];
  const approved = prompt.includes('round 2 of');
  writeFileSync(verdictPath, JSON.stringify(approved
    ? { verdict: 'APPROVED', blocking: [] }
    : { verdict: 'CHANGES_REQUESTED', blocking: [{ file: 'src/x.mjs', line: 1, issue: 'not a bug' }] }));
} else {
  const rebuttalPath = prompt.slice(prompt.indexOf('Write any rebuttal to')).split(String.fromCharCode(96))[1];
  writeFileSync(rebuttalPath, 'The finding does not apply.\\n');
}
`,
  );
  const originalPath = process.env.PATH;
  const original = console.log;
  console.log = () => {};
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    process.env.PATH = originalPath;
    console.log = original;
  }

  assert.equal(summary.stalled, null);
  assert.equal(await readFile(join(summary.runDir, 'response-round-1.md'), 'utf8'), 'The finding does not apply.\n');
});

test('an address phase with findings but no fix or rebuttal stalls', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['review', 'address'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  await stubCommand(
    binDir,
    'claude',
    `import { writeFileSync, readFileSync } from 'node:fs';
const prompt = process.argv.includes('--version') ? '' : readFileSync(0, 'utf8');
if (prompt.includes('Machine-readable verdict')) {
  const verdictPath = prompt.slice(prompt.indexOf('write this JSON to')).split(String.fromCharCode(96))[1];
  writeFileSync(verdictPath, JSON.stringify({
    verdict: 'CHANGES_REQUESTED',
    blocking: [{ file: 'src/x.mjs', line: 1, issue: 'fix it' }],
  }));
}
`,
  );
  const originalPath = process.env.PATH;
  const originalExitCode = process.exitCode;
  const original = console.log;
  console.log = () => {};
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    process.env.PATH = originalPath;
    process.exitCode = originalExitCode;
    console.log = original;
  }

  assert.equal(summary.stalled.phase, 'address');
  assert.match(summary.stalled.reason, /no fix commit and no rebuttal recorded/);
});

test('an inline repair with only head-advanced-or-rebuttal stalls without a fix or rebuttal', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: [{
    name: 'check',
    kind: 'agent',
    prompt: 'review',
    verdict: true,
    repair: [{
      name: 'fix',
      kind: 'agent',
      prompt: 'address',
      role: 'repair',
      postconditions: ['head-advanced-or-rebuttal'],
    }],
  }],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  await stubCommand(
    binDir,
    'claude',
    `import { writeFileSync, readFileSync } from 'node:fs';
const prompt = process.argv.includes('--version') ? '' : readFileSync(0, 'utf8');
if (prompt.includes('Machine-readable verdict')) {
  const verdictPath = prompt.slice(prompt.indexOf('write this JSON to')).split(String.fromCharCode(96))[1];
  writeFileSync(verdictPath, JSON.stringify({
    verdict: 'CHANGES_REQUESTED',
    blocking: [{ file: 'src/x.mjs', line: 1, issue: 'fix it' }],
  }));
}
`,
  );
  const originalPath = process.env.PATH;
  const originalExitCode = process.exitCode;
  const original = console.log;
  console.log = () => {};
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    process.env.PATH = originalPath;
    process.exitCode = originalExitCode;
    console.log = original;
  }

  assert.equal(summary.stalled.phase, 'fix');
  assert.match(summary.stalled.reason, /no fix commit and no rebuttal recorded/);
});

test('a non-code phase may complete without output or changes', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['docs'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  await stubCommand(binDir, 'claude', '');
  const originalPath = process.env.PATH;
  const original = console.log;
  console.log = () => {};
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    process.env.PATH = originalPath;
    console.log = original;
  }

  assert.equal(summary.stalled, null);
  assert.deepEqual(
    summary.phases.map((phase) => phase.name),
    ['docs'],
  );
});

test('a dry run reports prompts for the requested base branch without creating it', async () => {
  const { root, workItem, worktreeRoot } = await repoFixture({ phases: ['review'] });
  await createBranchWithCommit(root, 'feat/parent', 'PARENT.md', 'parent work\n');

  const original = console.log;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  let summary;
  try {
    summary = await runLoop({
      args: { taskFile: workItem, cwd: root, baseBranch: 'feat/parent', dryRun: true, yes: true },
    });
  } finally {
    console.log = original;
  }

  assert.equal(summary.worktree, join(worktreeRoot, 'ss-demo-feature'));
  await assert.rejects(readdir(summary.worktree), { code: 'ENOENT' });
  assert.equal(await git(root, 'branch', '--list', 'feat/ss-demo-feature'), '');
  assert.match(lines.join('\n'), /git diff feat\/parent\.\.\.HEAD/);
});

test('a missing explicit base is rejected before worktree creation', async () => {
  const { root, workItem, worktreeRoot } = await repoFixture();

  await assert.rejects(
    runLoop({
      args: { taskFile: workItem, cwd: root, baseBranch: 'does-not-exist', dryRun: true, yes: true },
    }),
    /--base-branch "does-not-exist" does not exist locally/,
  );
  assert.deepEqual(await readdir(worktreeRoot), []);
});

test('a dry-run resume does not consume its persisted base branch', async () => {
  const { root, workItem } = await repoFixture({ phases: ['review'] });
  await createBranchWithCommit(root, 'feat/parent', 'PARENT.md', 'parent work\n');
  const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  await state.record({ baseBranch: 'feat/parent' });

  const original = console.log;
  const resumedLines = [];
  console.log = (message) => resumedLines.push(String(message));
  try {
    await runLoop({ args: { taskFile: workItem, cwd: root, resume: true, dryRun: true, yes: true } });
  } finally {
    console.log = original;
  }
  assert.match(resumedLines.join('\n'), /base      : master/);
  assert.match(resumedLines.join('\n'), /git diff master\.\.\.HEAD/);
});

test('reusing a branch warns when an explicit base would have no effect', async () => {
  const { root, workItem } = await repoFixture({ phases: ['review'] });
  await createBranchWithCommit(root, 'feat/parent', 'PARENT.md', 'parent work\n');
  await git(root, 'branch', 'feat/ss-demo-feature');

  const original = console.log;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  try {
    await runLoop({
      args: { taskFile: workItem, cwd: root, baseBranch: 'feat/parent', dryRun: true, yes: true },
    });
  } finally {
    console.log = original;
  }

  assert.match(lines.join('\n'), /--base-branch has no effect on this run/);
});

test('a dry-run resume starts from a fresh verdict round', async () => {
  const { root, workItem } = await repoFixture({ phases: ['review'] });
  const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  await state.record({
    rounds: { review: 1 },
    reviewedShas: { review: { 1: 'abc123' } },
  });

  const original = console.log;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  try {
    await runLoop({ args: { taskFile: workItem, cwd: root, resume: true, dryRun: true, yes: true } });
  } finally {
    console.log = original;
  }

  const output = lines.join('\n');
  assert.match(output, /review \(round 1\/3\)/);
  assert.match(output, /none — review the cumulative branch diff/);
});

test('a dry-run --resume --from previews a completed phase without changing saved state', async () => {
  const { root, workItem } = await repoFixture({ phases: ['implement', 'docs', 'gate', 'review'] });
  const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  await state.record({
    completed: ['implement', 'docs', 'gate', 'review'],
    rounds: { review: 2 },
    reviewedShas: { review: { 2: 'abc123' } },
  });
  const statePath = join(root, '.loop/runs/ss-demo-feature/state.json');
  const before = await readFile(statePath, 'utf8');
  const original = console.log;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  try {
    await runLoop({ args: { taskFile: workItem, cwd: root, resume: true, from: 'review', dryRun: true, yes: true } });
  } finally {
    console.log = original;
  }
  assert.match(lines.join('\n'), /review \(round 1\/3\)/);
  assert.doesNotMatch(lines.join('\n'), /implement: already complete, skipping/);
  assert.equal(await readFile(statePath, 'utf8'), before);
});

test('implement prompt shows the current platform gate commands', async () => {
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: ['echo plain', { posix: 'echo posix', windows: 'echo win' }, { argv: ['node', '-v'] }],
  phases: ['implement'],
};
`,
  });
  const original = console.log;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  try {
    await runLoop({ args: { taskFile: workItem, cwd: root, dryRun: true, yes: true } });
  } finally {
    console.log = original;
  }
  const output = lines.join('\n');
  const platformCommand = process.platform === 'win32' ? 'echo win' : 'echo posix';
  assert.match(output, new RegExp(`echo plain\\n${platformCommand}\\nnode -v`));
  assert.doesNotMatch(output, /\[object Object\]/);
});

test('a dry-run resume does not replay a persisted repair checkpoint', async () => {
  const { root, workItem } = await repoFixture({
    phases: ['gate', 'review', 'address'],
  });
  const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  await state.record({
    completed: ['gate'],
    rounds: { review: 1 },
    reviewedShas: { review: { 1: 'abc123' } },
    pendingRepairs: {
      review: {
        round: 1,
        reviewedSha: 'abc123',
        verdict: { verdict: 'CHANGES_REQUESTED', blocking: [{ file: 'src/x.mjs', line: 1, issue: 'fix it' }] },
        nextRepair: 0,
      },
    },
  });

  const original = console.log;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  try {
    await runLoop({ args: { taskFile: workItem, cwd: root, resume: true, dryRun: true, yes: true } });
  } finally {
    console.log = original;
  }

  const output = lines.join('\n');
  assert.doesNotMatch(output, /address \(round 1 resume\)/);
  assert.match(output, /review \(round 1\/3\)/);
  assert.match(output, /would run: git --version/);
  assert.ok(output.indexOf('would run: git --version') < output.indexOf('review (round 1/3)'));
});

test('a dry-run resume does not start at a persisted address phase', async () => {
  const { root, workItem } = await repoFixture({ phases: ['review', 'address'] });
  const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  await state.record({
    rounds: { review: 1 },
    reviewedShas: { review: { 1: 'abc123' } },
    pendingRepairs: {
      review: {
        round: 1,
        reviewedSha: 'abc123',
        verdict: { verdict: 'CHANGES_REQUESTED', blocking: [{ file: 'src/x.mjs', line: 1, issue: 'fix it' }] },
        nextRepair: 0,
      },
    },
  });

  const original = console.log;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  try {
    await runLoop({ args: { taskFile: workItem, cwd: root, resume: true, dryRun: true, yes: true } });
  } finally {
    console.log = original;
  }

  const output = lines.join('\n');
  assert.doesNotMatch(output, /address \(round 1 resume\)/);
  assert.match(output, /review \(round 1\/3\)/);
});

test('a dry-run resume ignores a persisted review round cap', async () => {
  const { root, workItem } = await repoFixture({ phases: ['review'] });
  const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  await state.record({
    rounds: { review: 3 },
    reviewedShas: { review: { 3: 'abc123' } },
  });

  const original = console.log;
  const originalExitCode = process.exitCode;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, resume: true, dryRun: true, yes: true } });
  } finally {
    console.log = original;
    process.exitCode = originalExitCode;
  }

  assert.equal(summary.stalled, null);
  assert.match(lines.join('\n'), /review \(round 1\/3\)/);
});

test('a cap reached with outstanding findings checkpoints the owed repair', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['review', 'address'],
  maxRounds: 1,
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  await stubCommand(
    binDir,
    'claude',
    `import { writeFileSync, readFileSync } from 'node:fs';
const prompt = process.argv.includes('--version') ? '' : readFileSync(0, 'utf8');
if (prompt.includes('Machine-readable verdict')) {
  const verdictPath = prompt.slice(prompt.indexOf('write this JSON to')).split(String.fromCharCode(96))[1];
  writeFileSync(verdictPath, JSON.stringify({ verdict: 'CHANGES_REQUESTED', blocking: [{ file: 'src/x.mjs', line: 1, issue: 'fix it' }] }));
}
`,
  );

  const originalPath = process.env.PATH;
  const originalExitCode = process.exitCode;
  const original = console.log;
  console.log = () => {};
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    process.env.PATH = originalPath;
    process.exitCode = originalExitCode;
    console.log = original;
  }

  assert.equal(summary.stalled.reason, 'round cap reached');
  const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  assert.equal(state.data.pendingRepairs.review.round, 1, 'the last round is checkpointed as owed');
  assert.equal(state.data.pendingRepairs.review.nextRepair, 0);
});

test('a resumed repair reruns the agent when HEAD is still the reviewed tree', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const attemptsPath = join(await mkdtemp(join(tmpdir(), 'loop-attempts-')), 'count');
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['review', 'address'],
  maxRounds: 1,
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  await stubCommand(
    binDir,
    'claude',
    `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const prompt = process.argv.includes('-p') ? readFileSync(0, 'utf8') : null;
if (prompt?.includes('Machine-readable verdict')) {
  const verdictPath = prompt.slice(prompt.indexOf('write this JSON to')).split(String.fromCharCode(96))[1];
  writeFileSync(verdictPath, JSON.stringify({ verdict: 'CHANGES_REQUESTED', blocking: [{ file: 'src/x.mjs', line: 1, issue: 'fix it' }] }));
} else if (prompt) {
  appendFileSync(${JSON.stringify(attemptsPath)}, 'x');
  execFileSync('git', ['commit', '--allow-empty', '-m', 'fix: address findings']);
}
`,
  );

  const originalPath = process.env.PATH;
  const originalExitCode = process.exitCode;
  const original = console.log;
  console.log = () => {};
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  try {
    const first = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
    assert.equal(first.stalled.reason, 'round cap reached');

    // Reproduce the stuck state: an earlier round's repair commit already sits
    // on top of that round's stale baseline, and the latest review saw it.
    const staleBaseline = await git(first.worktree, 'rev-parse', 'HEAD');
    await git(first.worktree, 'commit', '--allow-empty', '-m', 'fix: earlier round repair');
    const reviewedSha = await git(first.worktree, 'rev-parse', 'HEAD');
    const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
    await state.record({
      phaseBaselines: { ...state.data.phaseBaselines, address: staleBaseline },
      reviewedShas: { review: { 1: reviewedSha } },
      pendingRepairs: { review: { ...state.data.pendingRepairs.review, reviewedSha } },
    });

    await runLoop({ args: { taskFile: workItem, cwd: root, resume: true, maxRounds: 2, yes: true } });
  } finally {
    process.env.PATH = originalPath;
    process.exitCode = originalExitCode;
    console.log = original;
  }

  assert.equal(await readFile(attemptsPath, 'utf8'), 'x', 'resume must invoke the address agent');
  const resumed = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  assert.equal(resumed.data.phaseBaselines.address, undefined, 'a completed repair clears its baseline');
  const reviewed = resumed.data.reviewedShas.review;
  assert.notEqual(reviewed[2], reviewed[1], 'round 2 reviews a new tree');
});

test('a dry-run resume with a raised cap ignores an owed repair', async () => {
  const { root, workItem } = await repoFixture({ phases: ['review', 'address'] });
  const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  await state.record({
    rounds: { review: 3 },
    reviewedShas: { review: { 3: 'abc123' } },
    pendingRepairs: {
      review: {
        round: 3,
        reviewedSha: 'abc123',
        verdict: { verdict: 'CHANGES_REQUESTED', blocking: [{ file: 'src/x.mjs', line: 1, issue: 'fix it' }] },
        nextRepair: 0,
      },
    },
  });

  const original = console.log;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  try {
    await runLoop({ args: { taskFile: workItem, cwd: root, resume: true, maxRounds: 5, dryRun: true, yes: true } });
  } finally {
    console.log = original;
  }

  const output = lines.join('\n');
  assert.doesNotMatch(output, /address \(round 3 resume\)/);
  assert.match(output, /review \(round 1\/5\)/);
});

test('a dry-run resume without a raised cap ignores the saved cap', async () => {
  const { root, workItem } = await repoFixture({ phases: ['review', 'address'] });
  const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  await state.record({
    rounds: { review: 3 },
    reviewedShas: { review: { 3: 'abc123' } },
    pendingRepairs: {
      review: {
        round: 3,
        reviewedSha: 'abc123',
        verdict: { verdict: 'CHANGES_REQUESTED', blocking: [{ file: 'src/x.mjs', line: 1, issue: 'fix it' }] },
        nextRepair: 0,
      },
    },
  });

  const original = console.log;
  const originalExitCode = process.exitCode;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, resume: true, dryRun: true, yes: true } });
  } finally {
    console.log = original;
    process.exitCode = originalExitCode;
  }

  assert.equal(summary.stalled, null);
  assert.match(lines.join('\n'), /review \(round 1\/3\)/);
  assert.doesNotMatch(lines.join('\n'), /round 3 resume/);
});

test('a configured remote is used and validated before the run starts', async () => {
  const trees = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  remote: 'upstream',
  worktreeRoot: ${JSON.stringify(trees)},
};
`,
  });
  const original = console.log;
  console.log = () => {};
  try {
    await assert.rejects(
      runLoop({ args: { taskFile: workItem, cwd: root, dryRun: true, yes: true } }),
      /Configured remote "upstream" does not exist/,
      'a misconfigured remote fails before any phase runs',
    );
    await git(root, 'remote', 'add', 'upstream', 'git@example.com:upstream/fixture.git');
    await git(root, 'remote', 'add', 'origin', 'git@example.com:elsewhere/fixture.git');
    const lines = [];
    console.log = (message) => lines.push(String(message));
    await runLoop({ args: { taskFile: workItem, cwd: root, phases: ['publish'], dryRun: true, yes: true } });
    assert.match(lines.join('\n'), /would push upstream\/feat\//, 'the configured remote wins over origin');
  } finally {
    console.log = original;
  }
});

test('a dry run records no state, so a later resume does not skip real work', async () => {
  const { root, workItem } = await repoFixture();
  const original = console.log;
  console.log = () => {};
  try {
    await runLoop({ args: { taskFile: workItem, cwd: root, dryRun: true, yes: true } });
  } finally {
    console.log = original;
  }
  const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  assert.deepEqual(state.data.completed, [], 'a dry run must not mark phases complete');
});

test('a dry-run stdin task is materialized when a later resume reads stdin', async () => {
  const { root } = await repoFixture();
  const { Readable } = await import('node:stream');
  const oldStdin = process.stdin;
  let dryRunSummary;
  try {
    const dryRunStdin = Readable.from(['dry-run task\n']);
    dryRunStdin.isTTY = false;
    Object.defineProperty(process, 'stdin', { value: dryRunStdin, configurable: true });
    dryRunSummary = await runLoop({
      args: { taskFile: '-', name: 'stdin-resume-task', cwd: root, dryRun: true, yes: true, phases: ['gate'] },
    });
    await assert.rejects(readFile(join(dryRunSummary.runDir, 'task.md')), { code: 'ENOENT' });

    const resumeStdin = Readable.from(['resumed task\n']);
    resumeStdin.isTTY = false;
    Object.defineProperty(process, 'stdin', { value: resumeStdin, configurable: true });
    const resumedSummary = await runLoop({
      args: { taskFile: '-', name: 'stdin-resume-task', cwd: root, resume: true, yes: true, phases: ['gate'] },
    });

    assert.equal(resumedSummary.taskFile, join(dryRunSummary.runDir, 'task.md'));
    assert.equal(await readFile(resumedSummary.taskFile, 'utf8'), 'resumed task\n');
  } finally {
    Object.defineProperty(process, 'stdin', { value: oldStdin, configurable: true });
  }
});

test('a failing gate stalls the run and exits non-zero', async () => {
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: ['node -e "process.exit(3)"'],
  worktreeRoot: ${JSON.stringify(await mkdtemp(join(tmpdir(), 'loop-trees-')))},
};
`,
  });
  const originalLog = console.log;
  const originalExitCode = process.exitCode;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, phases: ['gate'], yes: true } });
  } finally {
    console.log = originalLog;
    process.exitCode = originalExitCode;
  }
  assert.equal(summary.stalled.phase, 'gate');
  assert.match(summary.stalled.reason, /gate failed/);
  assert.deepEqual(summary.phases, [], 'a failing gate is not recorded as a completed phase');
  assert.match(lines.join('\n'), /stalled in "gate"/);
});

test('a failing gate uses its bounded repair transition and re-gates', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const repairScript = `
const fs = require('node:fs');
const git = (...args) => require('node:child_process').execFileSync('git', args);
fs.writeFileSync('gate-fixed', 'fixed\\n');
git('add', 'gate-fixed');
git('commit', '-m', 'fix: repair gate');
`;
  const { root, workItem } = await repoFixture({
    config: `export default {
  adapters: { mytool: { command() { return { command: process.execPath, args: ['-e', ${JSON.stringify(repairScript)}] }; } } },
  engines: { default: 'mytool' },
  gate: [${JSON.stringify({ argv: [process.execPath, '-e', "require('node:fs').existsSync('gate-fixed') || process.exit(1)"] })}],
  phases: [{ name: 'gate', repair: [{ name: 'fix-gate', kind: 'agent', role: 'repair', prompt: 'fix-gate', permissions: ['write-worktree'], postconditions: ['clean-tree', 'head-advanced'] }] }],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const original = console.log;
  console.log = () => {};
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true, maxRounds: 2 } });
  } finally {
    console.log = original;
  }
  assert.equal(summary.stalled, null);
  assert.deepEqual(
    summary.phases.map((phase) => phase.name),
    ['gate'],
  );
  const manifest = JSON.parse(await readFile(join(summary.runDir, 'manifest.json'), 'utf8'));
  assert.deepEqual(
    manifest.phases.map((entry) => entry.status),
    ['stalled', 'completed', 'completed'],
  );
  assert.equal(manifest.phases.at(-1).outputSha, await git(summary.worktree, 'rev-parse', 'HEAD'));
});

test('a resumed gate repair starts at its saved repair checkpoint before re-gating', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const eventLog = join(await mkdtemp(join(tmpdir(), 'loop-events-')), 'events.log');
  const repairScript = `
const fs = require('node:fs');
const git = (...args) => require('node:child_process').execFileSync('git', args);
fs.appendFileSync(${JSON.stringify(eventLog)}, 'repair\\n');
fs.writeFileSync('gate-fixed', 'fixed');
git('add', 'gate-fixed');
git('commit', '-m', 'fix: repair gate');
`;
  const { root, workItem } = await repoFixture({
    config: `export default {
  adapters: { mytool: { command() { return { command: process.execPath, args: ['-e', ${JSON.stringify(repairScript)}] }; } } },
  engines: { default: 'mytool' },
  gate: [${JSON.stringify({ argv: [process.execPath, '-e', `require('node:fs').appendFileSync(${JSON.stringify(eventLog)}, 'gate\\n'); require('node:fs').existsSync('gate-fixed') || process.exit(1)`] })}],
  phases: [{ name: 'gate', repair: [{ name: 'fix-gate', kind: 'agent', role: 'repair', prompt: 'fix-gate', permissions: ['write-worktree'], postconditions: ['clean-tree', 'head-advanced'] }] }],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  await state.record({
    pendingRepairs: {
      gate: {
        round: 1,
        reviewedSha: await git(root, 'rev-parse', 'HEAD'),
        verdict: { blocking: [] },
        gateOk: false,
        gateFailure: 'test -f gate-fixed\\ngate was red',
        nextRepair: 0,
      },
    },
  });

  const original = console.log;
  console.log = () => {};
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, resume: true, yes: true } });
  } finally {
    console.log = original;
  }

  assert.equal(summary.stalled, null);
  assert.deepEqual((await readFile(eventLog, 'utf8')).trim().split('\n'), ['repair', 'gate']);
  const resumedState = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  assert.equal(resumedState.data.pendingRepairs?.gate, undefined, 'the passing re-gate clears the saved checkpoint');
});
