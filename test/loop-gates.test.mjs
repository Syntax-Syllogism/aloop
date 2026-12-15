import './fast-process-identity.mjs';
import { stubCommand } from './stub-command.mjs';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hashConfig } from '../src/manifest.mjs';
import { runLoop } from '../src/pipeline.mjs';
import { APPROVED } from '../src/verdict.mjs';
import { git, repoFixture, openFixtureState } from './loop-fixtures.mjs';

test('a noted completed phase invalidates downstream gate and review attestations', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const gateLog = join(await mkdtemp(join(tmpdir(), 'loop-events-')), 'gates.log');
  const agentScript = `
const fs = require('node:fs');
const git = (...args) => require('node:child_process').execFileSync('git', args);
const prompt = process.argv[1];
if (prompt.includes('Take on the role of a senior developer')) {
  const path = prompt.slice(prompt.indexOf('write this JSON to')).split(String.fromCharCode(96))[1];
  fs.writeFileSync(path, JSON.stringify({ verdict: 'APPROVED', blocking: [] }));
} else {
  const file = prompt.includes('second implementation') ? 'second.txt' : 'first.txt';
  fs.writeFileSync(file, 'implemented');
  git('add', file);
  git('commit', '-m', 'feat: implement fixture');
}
`;
  const { root, workItem } = await repoFixture({
    config: `export default {
  adapters: { mytool: { command({ prompt }) { return { command: process.execPath, args: ['-e', ${JSON.stringify(agentScript)}, prompt] }; } } },
  engines: { default: 'mytool' },
  gate: [${JSON.stringify({ argv: [process.execPath, '-e', `require('node:fs').appendFileSync(${JSON.stringify(gateLog)}, 'gate\\n')`] })}],
  phases: ['implement', 'gate', 'review'],
  maxRounds: 1,
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });

  const original = console.log;
  console.log = () => {};
  let initial;
  let resumed;
  try {
    initial = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
    resumed = await runLoop({
      args: {
        taskFile: workItem,
        cwd: root,
        resume: true,
        from: 'implement',
        note: 'second implementation',
        yes: true,
      },
    });
  } finally {
    console.log = original;
  }

  assert.equal(initial.stalled, null);
  assert.equal(resumed.stalled, null);
  assert.deepEqual((await readFile(gateLog, 'utf8')).trim().split('\n'), ['gate', 'gate']);
  const manifest = JSON.parse(await readFile(join(resumed.runDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.phases.filter((entry) => entry.phase === 'gate' && entry.status === 'completed').length, 2);
  assert.equal(manifest.phases.filter((entry) => entry.phase === 'review' && entry.status === 'completed').length, 2);
  assert.equal(manifest.phases.filter((entry) => entry.phase === 'gate' && entry.status === 'skipped').length, 0);
  assert.equal(manifest.phases.filter((entry) => entry.phase === 'review' && entry.status === 'skipped').length, 0);
  const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  assert.equal(state.data.rounds.review, 1, 'the re-run review starts from its first round');
  assert.equal(state.data.reviewedShas.review[1], await git(resumed.worktree, 'rev-parse', 'HEAD'));
});

test('--resume --from reruns a completed implement phase and clears downstream state without a note', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const gateLog = join(await mkdtemp(join(tmpdir(), 'loop-events-')), 'gates.log');
  const agentScript = `
const fs = require('node:fs');
const git = (...args) => require('node:child_process').execFileSync('git', args);
const prompt = process.argv[1];
if (prompt.includes('Take on the role of a senior developer')) {
  const path = prompt.slice(prompt.indexOf('write this JSON to')).split(String.fromCharCode(96))[1];
  fs.writeFileSync(path, JSON.stringify({ verdict: 'APPROVED', blocking: [] }));
} else if (!prompt.includes('documentation-as-built pass')) {
  if (fs.existsSync('second.txt')) process.exit(1);
  const file = fs.existsSync('first.txt') ? 'second.txt' : 'first.txt';
  fs.writeFileSync(file, 'implemented');
  git('add', file);
  git('commit', '-m', 'feat: implement fixture');
}
`;
  const { root, workItem } = await repoFixture({
    config: `export default {
  adapters: { mytool: { command({ prompt }) { return { command: process.execPath, args: ['-e', ${JSON.stringify(agentScript)}, prompt] }; } } },
  engines: { default: 'mytool' },
  gate: [${JSON.stringify({ argv: [process.execPath, '-e', `require('node:fs').appendFileSync(${JSON.stringify(gateLog)}, 'gate\\n')`] })}],
  phases: ['implement', 'docs', 'gate', 'review'],
  maxRounds: 1,
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });

  const original = console.log;
  console.log = () => {};
  let initial;
  let resumed;
  try {
    initial = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
    const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
    await state.record({
      pendingRepairs: { review: { round: 1 } },
      phaseBaselines: { review: 'old-baseline' },
    });
    resumed = await runLoop({ args: { taskFile: workItem, cwd: root, resume: true, from: 'implement', yes: true } });
  } finally {
    console.log = original;
  }

  assert.equal(initial.stalled, null);
  assert.equal(resumed.stalled, null);
  assert.deepEqual(
    resumed.phases.map((phase) => phase.name),
    ['implement', 'docs', 'gate', 'review'],
  );
  assert.deepEqual((await readFile(gateLog, 'utf8')).trim().split('\n'), ['gate', 'gate']);
  const manifest = JSON.parse(await readFile(join(resumed.runDir, 'manifest.json'), 'utf8'));
  for (const phase of ['implement', 'docs', 'gate', 'review']) {
    assert.equal(manifest.phases.filter((entry) => entry.phase === phase && entry.status === 'completed').length, 2);
    assert.equal(manifest.phases.filter((entry) => entry.phase === phase && entry.status === 'skipped').length, 0);
  }
  const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  assert.equal(state.data.rounds.review, 1);
  assert.equal(state.data.pendingRepairs.review, undefined);
  assert.equal(state.data.phaseBaselines.review, undefined);

  console.log = () => {};
  try {
    const reviewOnly = await runLoop({
      args: { taskFile: workItem, cwd: root, resume: true, from: 'review', yes: true },
    });
    assert.equal(reviewOnly.stalled, null);
    assert.deepEqual(
      reviewOnly.phases.map((phase) => phase.name),
      ['review'],
    );
  } finally {
    console.log = original;
  }
  const afterReviewOnly = JSON.parse(await readFile(join(resumed.runDir, 'manifest.json'), 'utf8'));
  assert.equal(
    afterReviewOnly.phases.filter((entry) => entry.phase === 'review' && entry.status === 'completed').length,
    3,
  );
  assert.equal(
    afterReviewOnly.phases.filter((entry) => entry.phase === 'implement' && entry.status === 'completed').length,
    2,
  );
  assert.deepEqual((await readFile(gateLog, 'utf8')).trim().split('\n'), ['gate', 'gate']);
});

test('a noted review rerun clears nested repair baselines before addressing findings', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const agentScript = `
const fs = require('node:fs');
const git = (...args) => require('node:child_process').execFileSync('git', args);
const prompt = process.argv[1];
if (prompt.includes('Machine-readable verdict')) {
  const path = prompt.slice(prompt.indexOf('write this JSON to')).split(String.fromCharCode(96))[1];
  fs.writeFileSync(path, JSON.stringify(prompt.includes('round 2 of')
    ? { verdict: 'APPROVED', blocking: [] }
    : { verdict: 'CHANGES_REQUESTED', blocking: [{ file: 'src/x.mjs', line: 1, issue: 'fix it' }] }));
} else if (!fs.existsSync('repair.txt')) {
  fs.writeFileSync('repair.txt', 'repaired');
  git('add', 'repair.txt');
  git('commit', '-m', 'fix: address finding');
}
`;
  const { root, workItem } = await repoFixture({
    config: `export default {
  adapters: { mytool: { command({ prompt }) { return { command: process.execPath, args: ['-e', ${JSON.stringify(agentScript)}, prompt] }; } } },
  engines: { default: 'mytool' },
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['review', 'address'],
  maxRounds: 2,
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });

  const original = console.log;
  const originalExitCode = process.exitCode;
  console.log = () => {};
  let initial;
  let resumed;
  try {
    initial = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
    resumed = await runLoop({
      args: { taskFile: workItem, cwd: root, resume: true, from: 'review', note: 'recheck the review', yes: true },
    });
  } finally {
    console.log = original;
    process.exitCode = originalExitCode;
  }

  assert.equal(initial.stalled, null);
  assert.equal(resumed.stalled.phase, 'address');
  assert.match(resumed.stalled.reason, /no fix commit and no rebuttal recorded/);
});

test('a gate repair cap stalls with the last gate output', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  adapters: { mytool: { command() { return { command: process.execPath, args: ['-e', ''] }; } } },
  engines: { default: 'mytool' },
  gate: [${JSON.stringify({ argv: [process.execPath, '-e', `console.error('last-gate'); process.exit(1)`] })}],
  phases: [{ name: 'gate', repair: [{ name: 'fix-gate', kind: 'agent', role: 'repair', prompt: 'fix-gate', permissions: ['write-worktree'], postconditions: ['clean-tree'] }] }],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const original = console.log;
  const originalExitCode = process.exitCode;
  console.log = () => {};
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true, maxRounds: 2 } });
  } finally {
    console.log = original;
    process.exitCode = originalExitCode;
  }
  assert.match(summary.stalled.reason, /gate failed/);
  assert.match(summary.stalled.output, /last-gate/);
  const manifest = JSON.parse(await readFile(join(summary.runDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.phases.filter((entry) => entry.phase === 'gate').length, 3);
});

test('gate commands run through a shell so quoting and && survive', async () => {
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ posix: 'test "a b" = "a b" && node -e "process.exit(0)"', cmd: 'if "a b"=="a b" (echo matched && node -e "process.exit(0)") else exit /b 1' }],
  worktreeRoot: ${JSON.stringify(await mkdtemp(join(tmpdir(), 'loop-trees-')))},
};
`,
  });
  const original = console.log;
  console.log = () => {};
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, phases: ['gate'], yes: true } });
  } finally {
    console.log = original;
  }
  assert.equal(summary.stalled, null);
  assert.deepEqual(
    summary.phases.map((phase) => phase.name),
    ['gate'],
  );
});

test('gate commands accept argv entries and run without a shell', async () => {
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  worktreeRoot: ${JSON.stringify(await mkdtemp(join(tmpdir(), 'loop-trees-')))},
};
`,
  });
  const original = console.log;
  console.log = () => {};
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, phases: ['gate'], yes: true } });
  } finally {
    console.log = original;
  }
  assert.equal(summary.stalled, null);
  assert.deepEqual(
    summary.phases.map((phase) => phase.name),
    ['gate'],
  );
  const manifest = JSON.parse(await readFile(join(summary.runDir, 'manifest.json'), 'utf8'));
  const gateEntry = manifest.phases.find((entry) => entry.phase === 'gate');
  assert.equal(gateEntry.gateReceipts.length, 1);
  assert.equal(gateEntry.gateReceipts[0].command, 'node -e process.exit(0)');
  assert.equal(gateEntry.gateReceipts[0].exitCode, 0);
});

test('gate commands accept per-platform entries and pick the current platform variant', async () => {
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ posix: 'true', windows: 'cmd /c exit 0' }],
  worktreeRoot: ${JSON.stringify(await mkdtemp(join(tmpdir(), 'loop-trees-')))},
};
`,
  });
  const original = console.log;
  console.log = () => {};
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, phases: ['gate'], yes: true } });
  } finally {
    console.log = original;
  }
  assert.equal(summary.stalled, null);
});

test('setup commands accept argv entries and run without a shell', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  setup: [{ argv: ['node', '-e', "require('fs').writeFileSync('setup-marker', 'ok')"] }],
  gate: [{ argv: ['node', '-e', "process.exit(require('fs').readFileSync('setup-marker', 'utf8') === 'ok' ? 0 : 1)"] }],
  phases: ['gate'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const original = console.log;
  console.log = () => {};
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, phases: ['gate'], yes: true } });
  } finally {
    console.log = original;
  }
  assert.equal(summary.stalled, null);
  assert.equal(await readFile(join(summary.worktree, 'setup-marker'), 'utf8'), 'ok');
});

test('configured shell runs setup and gate commands', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const bin = await mkdtemp(join(tmpdir(), 'loop-shell-'));
  const shell = await stubCommand(
    bin,
    'fixture-shell',
    `
if (process.argv[2] !== '-c') process.exit(2);
const { writeFileSync, readFileSync } = await import('node:fs');
if (process.argv[3] === 'write fixture marker') {
  writeFileSync('shell-marker', 'setup');
} else if (process.argv[3] !== 'check fixture marker' || readFileSync('shell-marker', 'utf8') !== 'setup') {
  process.exit(1);
}
`,
  );
  const { root, workItem } = await repoFixture({
    config: `export default {
  shell: ${JSON.stringify(shell)},
  setup: ['write fixture marker'],
  gate: ['check fixture marker'],
  phases: ['gate'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const original = console.log;
  console.log = () => {};
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, phases: ['gate'], yes: true } });
  } finally {
    console.log = original;
  }
  assert.equal(summary.stalled, null);
  assert.equal(await readFile(join(summary.worktree, 'shell-marker'), 'utf8'), 'setup');
});

test('a normal run writes a schema-versioned manifest', async () => {
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['gate'],
  worktreeRoot: ${JSON.stringify(await mkdtemp(join(tmpdir(), 'loop-trees-')))},
};
`,
  });
  const original = console.log;
  console.log = () => {};
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    console.log = original;
  }

  const manifest = JSON.parse(await readFile(join(summary.runDir, 'manifest.json'), 'utf8'));
  const state = JSON.parse(await readFile(join(summary.runDir, 'state.json'), 'utf8'));
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.runId, state.runId);
  assert.equal(manifest.name, summary.task);
  assert.equal(manifest.worktree, summary.worktree);
  assert.equal(manifest.taskFile, workItem);
  assert.equal(manifest.snapshot, 'snapshot.json');
});

test('a normal run writes a reproducibility snapshot at start', async () => {
  const { root, workItem } = await repoFixture({
    config: `export default {
  adapters: {
    mytool: {
      command: () => ({ command: process.execPath, args: ['-e', ''] }),
      version: () => 'mytool 1.2.3',
    },
  },
  engines: { default: 'mytool' },
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: [
    { name: 'work', kind: 'agent', prompt: 'implement', postconditions: [] },
    { name: 'checks', kind: 'gate', commands: [{ argv: ['node', '-e', 'process.exit(0)'] }] },
  ],
  worktrees: false,
};
`,
  });
  const baseSha = await git(root, 'rev-parse', 'master');
  const original = console.log;
  console.log = () => {};
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    console.log = original;
  }

  const snapshot = JSON.parse(await readFile(join(summary.runDir, 'snapshot.json'), 'utf8'));
  const manifest = JSON.parse(await readFile(join(summary.runDir, 'manifest.json'), 'utf8'));
  assert.equal(snapshot.snapshotVersion, 1);
  assert.equal(snapshot.baseSha, baseSha);
  assert.equal(snapshot.branch, summary.branch);
  assert.equal(snapshot.baseBranch, 'master');
  assert.equal(snapshot.configHash, hashConfig(snapshot.resolvedConfig));
  assert.equal(snapshot.configHash, manifest.phases.find((phase) => phase.phase === 'work').configHash);
  assert.deepEqual(snapshot.promptHashes, {
    source: 'manifest.json',
    selector: 'phases[*].promptHash',
  });
  assert.deepEqual(snapshot.engineVersions, { mytool: 'mytool 1.2.3' });
  assert.deepEqual(snapshot.gateDefinitions, {
    default: [{ argv: ['node', '-e', 'process.exit(0)'] }],
    phases: [{ name: 'checks', commands: [{ argv: ['node', '-e', 'process.exit(0)'] }] }],
  });
  assert.equal(snapshot.environment.nodeVersion, process.version);
  assert.equal(snapshot.environment.platform, process.platform);
  assert.equal(snapshot.environment.cwd, process.cwd());
  assert.equal(snapshot.environment.timestamp, snapshot.capturedAt);
  assert.match(snapshot.aloopVersion, /^\d+\.\d+\.\d+/);
});

test('a snapshot omits unavailable engine versions', async () => {
  const { root, workItem } = await repoFixture({
    config: `export default {
  adapters: {
    mytool: { command: () => ({ command: process.execPath, args: ['-e', ''] }) },
  },
  engines: { default: 'mytool' },
  phases: [{ name: 'work', kind: 'agent', prompt: 'implement', postconditions: [] }],
  worktrees: false,
};
`,
  });
  const original = console.log;
  console.log = () => {};
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    console.log = original;
  }

  const snapshot = JSON.parse(await readFile(join(summary.runDir, 'snapshot.json'), 'utf8'));
  assert.deepEqual(snapshot.engineVersions, {});
});

test('an approving reviewer after a failed repair gate stalls cleanly', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const reviewMarker = `review-one-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [${JSON.stringify({ argv: [process.execPath, '-e', `if (require('node:fs').existsSync(${JSON.stringify(reviewMarker)})) process.exit(1)`] })}],
  phases: ['gate', 'review', 'address'],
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
const cwd = process.env.FIXTURE_WORKTREE;
const marker = '${reviewMarker}';
if (prompt.includes('Machine-readable verdict')) {
  const blocking = existsSync(join(cwd, marker)) ? [] : [{ file: 'src/x.mjs', line: 1, issue: 'fix it' }];
  writeFileSync(prompt.slice(prompt.indexOf('write this JSON to')).split(String.fromCharCode(96))[1], JSON.stringify({ verdict: blocking.length ? 'CHANGES_REQUESTED' : 'APPROVED', blocking }));
} else {
  writeFileSync(join(cwd, marker), '');
  execFileSync('git', ['add', marker], { cwd });
  execFileSync('git', ['commit', '-m', 'fix: preserve failed repair gate'], { cwd });
}
`,
  );

  const originalPath = process.env.PATH;
  const originalWorktree = process.env.FIXTURE_WORKTREE;
  const originalExitCode = process.exitCode;
  let summary;
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  process.env.FIXTURE_WORKTREE = join(worktreeRoot, 'ss-demo-feature');
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    process.env.PATH = originalPath;
    if (originalWorktree === undefined) delete process.env.FIXTURE_WORKTREE;
    else process.env.FIXTURE_WORKTREE = originalWorktree;
    process.exitCode = originalExitCode;
  }

  assert.equal(summary.stalled.phase, 'review');
  assert.equal(summary.stalled.reason, 'approval withheld: repair gate remains failing');
  assert.match(summary.stalled.output, new RegExp(reviewMarker));
});

test('a read-only reviewer stalls when it changes a worktree file', async () => {
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['review'],
  worktrees: false,
};
`,
  });
  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  await stubCommand(
    binDir,
    'claude',
    `import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const prompt = process.argv.includes('--version') ? '' : readFileSync(0, 'utf8');
if (process.argv[2] === '--version') process.exit(0);
const verdictPath = prompt.slice(prompt.indexOf('write this JSON to')).split(String.fromCharCode(96))[1];
const worktree = process.env.FIXTURE_WORKTREE;
writeFileSync(join(worktree, 'review-tampered.txt'), 'must be rejected');
writeFileSync(verdictPath, JSON.stringify({ verdict: 'APPROVED', blocking: [] }));
`,
  );

  const originalPath = process.env.PATH;
  const originalWorktree = process.env.FIXTURE_WORKTREE;
  const originalLog = console.log;
  const originalExitCode = process.exitCode;
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  process.env.FIXTURE_WORKTREE = root;
  console.log = () => {};
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    process.env.PATH = originalPath;
    if (originalWorktree === undefined) delete process.env.FIXTURE_WORKTREE;
    else process.env.FIXTURE_WORKTREE = originalWorktree;
    console.log = originalLog;
    process.exitCode = originalExitCode;
  }

  assert.equal(await readFile(join(root, 'review-tampered.txt'), 'utf8'), 'must be rejected');
  assert.equal(summary.stalled.phase, 'review');
  assert.match(summary.stalled.reason, /changed files in the worktree/);
});

test('a reviewer cannot consume a stale approval from the same round', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['review'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const runDir = join(root, '.loop/runs/ss-demo-feature');
  await mkdir(runDir, { recursive: true });
  const verdictPath = join(runDir, 'verdict-round-1.json');
  await writeFile(verdictPath, '{"verdict":"APPROVED","blocking":[]}');

  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  await stubCommand(
    binDir,
    'claude',
    `import { writeFileSync, readFileSync } from 'node:fs';
const prompt = process.argv.includes('--version') ? '' : readFileSync(0, 'utf8');
const path = prompt.slice(prompt.indexOf('write this JSON to')).split(String.fromCharCode(96))[1];
writeFileSync(path, JSON.stringify({ verdict: 'CHANGES_REQUESTED', blocking: [{ issue: 'fix it' }] }));
`,
  );

  const originalPath = process.env.PATH;
  const originalLog = console.log;
  const originalExitCode = process.exitCode;
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  console.log = () => {};
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    process.env.PATH = originalPath;
    console.log = originalLog;
    process.exitCode = originalExitCode;
  }

  assert.equal(summary.stalled.phase, 'review');
  assert.equal(summary.stalled.reason, 'no repair phase configured');
  assert.equal(summary.phases[0].verdict, 'CHANGES_REQUESTED');
  assert.deepEqual(JSON.parse(await readFile(verdictPath, 'utf8')), {
    verdict: 'CHANGES_REQUESTED',
    blocking: [{ issue: 'fix it' }],
  });
});

test('a silent reviewer stalls instead of consuming a stale verdict', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['review'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const runDir = join(root, '.loop/runs/ss-demo-feature');
  await mkdir(runDir, { recursive: true });
  await writeFile(join(runDir, 'verdict-round-1.json'), '{"verdict":"APPROVED","blocking":[]}');

  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  await stubCommand(binDir, 'claude', '');

  const originalPath = process.env.PATH;
  const originalLog = console.log;
  const originalExitCode = process.exitCode;
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  console.log = () => {};
  try {
    await assert.rejects(
      runLoop({ args: { taskFile: workItem, cwd: root, yes: true } }),
      /The review phase did not write a verdict to .*verdict-round-1\.json\./,
    );
  } finally {
    process.env.PATH = originalPath;
    console.log = originalLog;
    process.exitCode = originalExitCode;
  }
});

test('a dry run honours an overridden phase list', async () => {
  const { root, workItem } = await repoFixture({ phases: ['implement', 'gate'] });
  const original = console.log;
  console.log = () => {};
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, dryRun: true, yes: true } });
  } finally {
    console.log = original;
  }
  assert.deepEqual(
    summary.phases.map((phase) => phase.name),
    ['implement'],
  );
});

test('switching engines drops the configured model and effort (they are vendor-specific)', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  engines: { default: { name: 'claude', model: 'sonnet', effort: 'high' } },
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['implement'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const original = console.log;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  try {
    await runLoop({ args: { taskFile: workItem, cwd: root, engine: 'codex', dryRun: true, yes: true } });
  } finally {
    console.log = original;
  }
  // `sonnet` is a claude model; handing it to codex is nonsense, so the switch
  // drops it and codex falls back to its own default.
  assert.match(lines.join('\n'), /engine: codex\s+prompt:/);
  assert.doesNotMatch(lines.join('\n'), /model: sonnet/);
});

test('--engine keeps the configured model and effort when the engine is unchanged', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  engines: { default: { name: 'claude', model: 'sonnet', effort: 'high' } },
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['implement'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const original = console.log;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  try {
    await runLoop({ args: { taskFile: workItem, cwd: root, engine: 'claude', dryRun: true, yes: true } });
  } finally {
    console.log = original;
  }
  assert.match(lines.join('\n'), /engine: claude\s+model: sonnet\s+effort: high/);
});
