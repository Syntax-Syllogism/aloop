import './fast-process-identity.mjs';
import { stubCommand, realGit } from './stub-command.mjs';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCommand } from '../src/command.mjs';
import { computeRunMetrics } from '../src/metrics.mjs';
import { RunState } from '../src/state.mjs';
import { publish } from '../src/publish.mjs';
import { runLoop } from '../src/pipeline.mjs';
import { APPROVED } from '../src/verdict.mjs';
import { git, repoFixture, openFixtureState } from './loop-fixtures.mjs';

const exec = promisify(execFile);

async function assertZeroBudgetStopsBeforeAgent(field) {
  const marker = `zero-${field}-agent-ran`;
  const agentScript = `
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(marker)}, 'ran');
`;
  const { root, workItem } = await repoFixture({
    config: `export default {
  adapters: {
    metered: {
      command() {
        return { command: process.execPath, args: ['-e', ${JSON.stringify(agentScript)}] };
      },
    },
  },
  engines: { default: 'metered' },
  phases: [{ name: 'agent', kind: 'agent', prompt: 'docs' }],
  budget: { ${field}: 0 },
  worktrees: false,
};
`,
  });
  const original = console.log;
  const originalExitCode = process.exitCode;
  console.log = () => {};
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    console.log = original;
    process.exitCode = originalExitCode;
  }

  assert.equal(summary.stalled.phase, 'agent');
  assert.equal(summary.stalled.reason, `budget exhausted: ${field}`);
  await assert.rejects(readFile(join(root, marker)), { code: 'ENOENT' });
}

test('a dry run plans every phase without creating state, a worktree, or a branch', async () => {
  const { root, workItem, worktreeRoot } = await repoFixture();
  const original = console.log;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, dryRun: true, yes: true } });
  } finally {
    console.log = original;
  }

  assert.equal(summary.branch, 'feat/ss-demo-feature');
  assert.equal(summary.stalled, null);
  assert.equal(summary.worktree, join(worktreeRoot, 'ss-demo-feature'));
  assert.equal(summary.runDir, join(root, '.loop/runs/ss-demo-feature'));
  await assert.rejects(readdir(summary.worktree), { code: 'ENOENT' });
  await assert.rejects(readdir(summary.runDir), { code: 'ENOENT' });
  await assert.rejects(readFile(join(summary.runDir, 'snapshot.json')), { code: 'ENOENT' });
  assert.equal(await git(root, 'branch', '--list', 'feat/ss-demo-feature'), '');

  const output = lines.join('\n');
  assert.match(output, /implement → docs → gate → review → pr-description → publish/);
  assert.match(output, /would run: git --version/, 'gate is planned, not executed');
  assert.match(output, /Your task is described in `.*ss-demo-feature\.md`/, 'the implement prompt is rendered');
  assert.match(output, /record the question and assumption in `.*notes\.md`/);
  assert.match(output, /commit the implementation and its targeted tests/, 'implementation commits before review');
  assert.match(output, /review-round-1\.md/);
  assert.match(output, /Machine-readable verdict/);
  assert.doesNotMatch(output, /Commit it separately|commit .* in .* as a separate commit/i);
  assert.match(output, /git diff master\.\.\.HEAD/, 'review inspects the cumulative branch diff');
  assert.match(output, /\(none — review the cumulative branch diff\)/, 'first review has no prior review SHA');
  assert.doesNotMatch(output, /\{\{/, 'no placeholder survives rendering');
});

test('a completed agent phase writes a commit-attested manifest entry', async () => {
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
writeFileSync('implemented.txt', 'done\\n');
execFileSync('git', ['add', 'implemented.txt']);
execFileSync('git', ['commit', '-m', 'feat: implement fixture']);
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
  const manifest = JSON.parse(await readFile(join(summary.runDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifestVersion, 1);
  assert.equal(manifest.phases.length, 1);
  const [entry] = manifest.phases;
  assert.equal(entry.phase, 'implement');
  assert.equal(entry.role, 'agent');
  assert.equal(entry.status, 'completed');
  assert.match(entry.inputSha, /^[0-9a-f]{40}$/);
  assert.match(entry.outputSha, /^[0-9a-f]{40}$/);
  assert.notEqual(entry.inputSha, entry.outputSha);
  assert.match(entry.promptHash, /^[0-9a-f]{64}$/);
  assert.equal(entry.promptInput.template, 'implement');
  assert.equal(typeof entry.promptInput.templateBody, 'string');
  assert.equal(entry.promptInput.variables.TASK_NAME, 'ss-demo-feature');
  assert.equal(entry.promptInput.operatorNote, null);
  assert.match(entry.configHash, /^[0-9a-f]{64}$/);
  assert.deepEqual(entry.engine, { name: 'claude' });
  assert.ok(entry.artifacts.includes('implement.log'));
  assert.equal(typeof entry.durationMs, 'number');
});

test('a token budget stalls before the next phase and resumes after raising the limit', async () => {
  const meteredScript = `
const fs = require('node:fs');
const git = (...args) => require('node:child_process').execFileSync('git', ['-c', 'user.name=Loop Test', '-c', 'user.email=loop@example.com', ...args]);
const n = fs.readdirSync('.').filter((file) => /^budget-phase-.*[.]txt$/.test(file)).length;
const file = 'budget-phase-' + (n + 1) + '.txt';
fs.writeFileSync(file, 'done\\n');
git('add', file);
git('commit', '-m', 'feat: metered phase');
`;
  const { root, workItem } = await repoFixture({
    config: `export default {
  adapters: {
    metered: {
      command() {
        return { command: process.execPath, args: ['-e', ${JSON.stringify(meteredScript)}] };
      },
      usage: () => ({ tokens: 10, cost: 0.1 }),
    },
  },
  engines: { default: 'metered' },
  phases: [
    { name: 'first', kind: 'agent', prompt: 'docs' },
    { name: 'second', kind: 'agent', prompt: 'docs' },
  ],
  budget: { tokens: 10, usd: 0.2 },
  worktrees: false,
};
`,
  });
  const original = console.log;
  const originalExitCode = process.exitCode;
  console.log = () => {};
  let firstSummary;
  try {
    firstSummary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    console.log = original;
    process.exitCode = originalExitCode;
  }

  assert.equal(firstSummary.stalled.phase, 'second');
  assert.equal(firstSummary.stalled.reason, 'budget exhausted: tokens');
  const firstManifest = JSON.parse(await readFile(join(firstSummary.runDir, 'manifest.json'), 'utf8'));
  assert.deepEqual(
    firstManifest.phases.map((entry) => [entry.phase, entry.status]),
    [
      ['first', 'completed'],
      ['second', 'stalled'],
    ],
  );

  await writeFile(
    join(root, 'loop.config.mjs'),
    `export default {
  adapters: {
    metered: {
      command() {
        return { command: process.execPath, args: ['-e', ${JSON.stringify(meteredScript)}] };
      },
      usage: () => ({ tokens: 10, cost: 0.1 }),
    },
  },
  engines: { default: 'metered' },
  phases: [
    { name: 'first', kind: 'agent', prompt: 'docs' },
    { name: 'second', kind: 'agent', prompt: 'docs' },
  ],
  budget: { tokens: 30, usd: 0.3 },
  worktrees: false,
};
`,
  );
  let resumedSummary;
  try {
    resumedSummary = await runLoop({ args: { taskFile: workItem, cwd: root, resume: true, yes: true } });
  } finally {
    process.exitCode = originalExitCode;
  }
  assert.equal(resumedSummary.stalled, null);
  assert.deepEqual(
    resumedSummary.phases.map((phase) => phase.name),
    ['second'],
  );
});

test('a zero token budget stalls before the first agent invocation', async () => {
  await assertZeroBudgetStopsBeforeAgent('tokens');
});

test('a zero dollar budget stalls before the first agent invocation', async () => {
  await assertZeroBudgetStopsBeforeAgent('usd');
});

test('a budget stall inside a review repair preserves usage and blocks unchanged resume', async () => {
  const verdictScript = `
const fs = require('node:fs');
const { dirname, join } = require('node:path');
const prompt = process.argv[1];
const verdictPath = prompt.split('write this JSON to ')[1].split(String.fromCharCode(96))[1];
const attemptsPath = join(dirname(verdictPath), 'review-attempts');
const attempts = fs.existsSync(attemptsPath) ? Number(fs.readFileSync(attemptsPath, 'utf8')) + 1 : 1;
fs.writeFileSync(attemptsPath, String(attempts));
fs.writeFileSync(verdictPath, JSON.stringify({ verdict: 'CHANGES_REQUESTED', blocking: [{ issue: 'fix it' }] }));
`;
  const { root, workItem } = await repoFixture({
    config: `export default {
  adapters: {
    metered: {
      command({ prompt }) {
        return { command: process.execPath, args: ['-e', ${JSON.stringify(verdictScript)}, prompt] };
      },
      usage: () => ({ tokens: 10, cost: 0.1 }),
    },
  },
  engines: { default: 'metered' },
  phases: ['review', 'address'],
  budget: { tokens: 10 },
  worktrees: false,
};
`,
  });
  const original = console.log;
  const originalExitCode = process.exitCode;
  console.log = () => {};
  let firstSummary;
  let resumedSummary;
  try {
    firstSummary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
    resumedSummary = await runLoop({ args: { taskFile: workItem, cwd: root, resume: true, yes: true } });
  } finally {
    console.log = original;
    process.exitCode = originalExitCode;
  }

  assert.equal(firstSummary.stalled.phase, 'address');
  assert.equal(firstSummary.stalled.reason, 'budget exhausted: tokens');
  assert.equal(resumedSummary.stalled.phase, 'review');
  assert.equal(resumedSummary.stalled.reason, 'budget exhausted: tokens');
  assert.equal(
    await readFile(join(firstSummary.runDir, 'review-attempts'), 'utf8'),
    '1',
    'unchanged resume must not invoke the reviewer again',
  );

  const manifest = JSON.parse(await readFile(join(firstSummary.runDir, 'manifest.json'), 'utf8'));
  const repairStall = manifest.phases.find((entry) => entry.phase === 'address');
  assert.equal(repairStall.budgetStall, true);
  assert.equal(repairStall.tokens, undefined);
  assert.equal(repairStall.cost, undefined);
  const metrics = computeRunMetrics(manifest);
  assert.equal(metrics.total.tokens, 10, 'budget bookkeeping must not make known usage unknown');
  assert.equal(metrics.total.cost, 0.1);
});

test('a final-phase budget stall finalizes after raising the limit without rerunning', async () => {
  const finalScript = `
const fs = require('node:fs');
const attempts = fs.existsSync('final-runs') ? Number(fs.readFileSync('final-runs', 'utf8')) + 1 : 1;
fs.writeFileSync('final-runs', String(attempts));
`;
  const { root, workItem } = await repoFixture({
    config: `export default {
  adapters: {
    metered: {
      command() {
        return { command: process.execPath, args: ['-e', ${JSON.stringify(finalScript)}] };
      },
      usage: () => ({ tokens: 10, cost: 0.1 }),
    },
  },
  engines: { default: 'metered' },
  phases: [{ name: 'final', kind: 'agent', prompt: 'docs', permissions: ['write-worktree'] }],
  budget: { tokens: 10 },
  worktrees: false,
};
`,
  });
  const original = console.log;
  const originalExitCode = process.exitCode;
  console.log = () => {};
  let firstSummary;
  let resumedSummary;
  let forcedSummary;
  try {
    firstSummary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
    resumedSummary = await runLoop({ args: { taskFile: workItem, cwd: root, resume: true, yes: true } });
    forcedSummary = await runLoop({ args: { taskFile: workItem, cwd: root, resume: true, from: 'final', yes: true } });
  } finally {
    console.log = original;
    process.exitCode = originalExitCode;
  }

  assert.equal(firstSummary.stalled.phase, 'final');
  assert.equal(firstSummary.stalled.reason, 'budget exhausted: tokens');
  assert.equal(resumedSummary.stalled.phase, 'final');
  assert.equal(resumedSummary.stalled.reason, 'budget exhausted: tokens');
  assert.equal(forcedSummary.stalled.phase, 'final');
  assert.equal(forcedSummary.stalled.reason, 'budget exhausted: tokens');
  assert.equal(
    await readFile(join(root, 'final-runs'), 'utf8'),
    '1',
    'unchanged resume must not rerun the final phase',
  );

  const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  assert.deepEqual(
    state.data.completed,
    ['final'],
    'terminal budget exhaustion must checkpoint the completed final phase',
  );
  assert.equal(state.data.phases.final.budgetExhausted, true);
  const manifest = JSON.parse(await readFile(join(firstSummary.runDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.phases.filter((entry) => entry.phase === 'final').length, 4);
  assert.equal(manifest.phases.at(-1).budgetStall, true);

  await writeFile(
    join(root, 'loop.config.mjs'),
    `export default {
  adapters: {
    metered: {
      command() {
        return { command: process.execPath, args: ['-e', ${JSON.stringify(finalScript)}] };
      },
      usage: () => ({ tokens: 10, cost: 0.1 }),
    },
  },
  engines: { default: 'metered' },
  phases: [{ name: 'final', kind: 'agent', prompt: 'docs', permissions: ['write-worktree'] }],
  budget: { tokens: 20 },
  worktrees: false,
};
`,
  );
  const completedSummary = await runLoop({ args: { taskFile: workItem, cwd: root, resume: true, yes: true } });
  assert.equal(completedSummary.stalled, null);
  assert.deepEqual(
    completedSummary.phases.map((phase) => phase.name),
    ['final'],
  );
  assert.equal(
    await readFile(join(root, 'final-runs'), 'utf8'),
    '1',
    'raised-budget resume must not rerun the final phase',
  );

  const completedState = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  assert.deepEqual(completedState.data.completed, ['final']);
  assert.equal(completedState.data.phases.final.budgetExhausted, false);
});

test('a wall-clock budget stalls between phases', async (t) => {
  const { root, workItem } = await repoFixture({
    config: `export default {
  phases: [
    { name: 'slow', kind: 'gate', commands: [{ argv: ['node', '-e', 'console.log("slow gate")'] }] },
    { name: 'next', kind: 'gate', commands: [{ argv: ['node', '-e', 'process.exit(0)'] }] },
  ],
  budget: { wallClockMs: 500 },
  worktrees: false,
};
`,
  });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const originalExitCode = process.exitCode;
  t.mock.method(console, 'log', (line) => {
    if (line.startsWith('  $ ') && line.includes('slow gate')) t.mock.timers.tick(600);
  });
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    process.exitCode = originalExitCode;
  }
  assert.equal(summary.stalled.phase, 'next');
  assert.equal(summary.stalled.reason, 'budget exhausted: wallClockMs');
});

test('an agent with unavailable cost warns and does not silently pass a dollar budget', async () => {
  const marker = 'unavailable-cost-agent-ran';
  const agentScript = `
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(marker)}, 'ran');
`;
  const { root, workItem } = await repoFixture({
    config: `export default {
  adapters: {
    unmetered: {
      command() {
        return { command: process.execPath, args: ['-e', ${JSON.stringify(agentScript)}] };
      },
    },
  },
  engines: { default: 'unmetered' },
  phases: [{ name: 'agent', kind: 'agent', prompt: 'docs', permissions: ['write-worktree'] }],
  budget: { usd: 1 },
  worktrees: false,
};
`,
  });
  const original = console.log;
  const originalExitCode = process.exitCode;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    console.log = original;
    process.exitCode = originalExitCode;
  }
  assert.equal(summary.stalled, null);
  assert.equal(await readFile(join(root, marker), 'utf8'), 'ran');
  assert.match(lines.join('\n'), /cost usage is unavailable; the dollar budget cannot be enforced/);
});

test('runCommand reports the exit code when a child exits without reading stdin', async () => {
  const input = 'x'.repeat(8 * 1024 * 1024);
  await assert.rejects(runCommand(process.execPath, ['-e', 'process.exit(23)'], { input }), { code: 23 });
});

test('a failing implementation agent writes a stalled manifest entry before rejecting', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  phases: ['implement'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  await stubCommand(
    binDir,
    'claude',
    "if (process.argv[2] !== '--version') { console.error('implementation failed'); process.exit(7); }",
  );
  const originalPath = process.env.PATH;
  const original = console.log;
  console.log = () => {};
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  try {
    await assert.rejects(runLoop({ args: { taskFile: workItem, cwd: root, yes: true } }), /Command failed: claude/);
  } finally {
    process.env.PATH = originalPath;
    console.log = original;
  }

  const runDir = join(root, '.loop/runs/ss-demo-feature');
  const manifest = JSON.parse(await readFile(join(runDir, 'manifest.json'), 'utf8'));
  const [entry] = manifest.phases;
  assert.equal(entry.phase, 'implement');
  assert.equal(entry.role, 'agent');
  assert.equal(entry.status, 'stalled');
  assert.match(entry.inputSha, /^[0-9a-f]{40}$/);
  assert.match(entry.outputSha, /^[0-9a-f]{40}$/);
  assert.match(entry.promptHash, /^[0-9a-f]{64}$/);
  assert.match(entry.configHash, /^[0-9a-f]{64}$/);
  assert.deepEqual(entry.engine, { name: 'claude' });
  assert.equal(entry.failure.code, 7);
  assert.equal(entry.failure.command, 'claude');
  assert.equal(entry.failure.timedOut, false);
  await readFile(join(runDir, 'implement.log'));
});

test('a failing verdict agent writes a stalled manifest entry before rejecting', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  phases: ['review'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  await stubCommand(
    binDir,
    'claude',
    "if (process.argv[2] !== '--version') { console.error('review failed'); process.exit(9); }",
  );
  const originalPath = process.env.PATH;
  const original = console.log;
  console.log = () => {};
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  try {
    await assert.rejects(runLoop({ args: { taskFile: workItem, cwd: root, yes: true } }), /Command failed: claude/);
  } finally {
    process.env.PATH = originalPath;
    console.log = original;
  }

  const runDir = join(root, '.loop/runs/ss-demo-feature');
  const manifest = JSON.parse(await readFile(join(runDir, 'manifest.json'), 'utf8'));
  const [entry] = manifest.phases;
  assert.equal(entry.phase, 'review');
  assert.equal(entry.role, 'verdict');
  assert.equal(entry.status, 'stalled');
  assert.deepEqual(entry.failure, {
    command: 'claude',
    code: 9,
    timedOut: false,
    engine: { stderrTail: 'review failed' },
  });
  await readFile(join(runDir, 'review.log'));
});

test('a gate manifest entry records each command receipt and a stall', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }, { argv: ['node', '-e', 'process.exit(1)'] }],
  phases: ['gate'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
  `,
  });
  const originalExitCode = process.exitCode;
  const original = console.log;
  console.log = () => {};
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    console.log = original;
    process.exitCode = originalExitCode;
  }

  assert.equal(summary.stalled.phase, 'gate');
  const manifest = JSON.parse(await readFile(join(summary.runDir, 'manifest.json'), 'utf8'));
  const [entry] = manifest.phases;
  assert.equal(entry.role, 'gate');
  assert.equal(entry.status, 'stalled');
  assert.deepEqual(
    entry.gateReceipts.map((receipt) => [receipt.command, receipt.exitCode]),
    [
      ['node -e process.exit(0)', 0],
      ['node -e process.exit(1)', 1],
    ],
  );
  assert.ok(entry.gateReceipts.every((receipt) => typeof receipt.durationMs === 'number'));
});

test('a silent passing gate declares a log artifact that exists', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['gate'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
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
  const [entry] = manifest.phases;
  assert.equal(entry.status, 'completed');
  assert.deepEqual(entry.artifacts, ['gate.log']);
  await readFile(join(summary.runDir, 'gate.log'));
});

test('a verdict manifest entry binds the verdict to its reviewed SHA', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  phases: ['review'],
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
const verdictPath = prompt.slice(prompt.indexOf('write this JSON to')).split(String.fromCharCode(96))[1];
writeFileSync(verdictPath, JSON.stringify({ verdict: 'APPROVED', blocking: [], nits: [], summary: 'looks good' }));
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

  const state = await RunState.open(join(root, '.loop/runs'), 'ss-demo-feature', {}, { resume: true });
  const manifest = JSON.parse(await readFile(join(summary.runDir, 'manifest.json'), 'utf8'));
  const [entry] = manifest.phases;
  assert.equal(entry.role, 'verdict');
  assert.equal(entry.status, 'completed');
  assert.equal(entry.verdict.verdict, 'APPROVED');
  assert.equal(entry.verdict.sha, state.data.reviewedShas.review[1]);
  assert.equal(entry.artifacts.includes('verdict-round-1.json'), true);
});

test('the approved description is pushed and published with verified PR metadata', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  remote: 'origin',
  phases: ['implement', 'docs', 'gate', 'review', 'pr-description', 'publish'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const remoteRepo = await mkdtemp(join(tmpdir(), 'loop-remote-'));
  await git(remoteRepo, 'init', '--bare');
  await git(root, 'remote', 'add', 'origin', 'git@github.com:example/project.git');
  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  const realGitPath = await realGit();
  if (process.platform === 'win32') {
    await stubCommand(
      binDir,
      'git',
      `import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
if (args[0] === 'push' && args[2] === 'origin') args[2] = process.env.FAKE_REMOTE;
if (args[0] === 'ls-remote' && args[1] === 'origin') args[1] = process.env.FAKE_REMOTE;
const result = spawnSync(process.env.FAKE_GIT_PATH, args, { stdio: 'inherit' });
process.exit(result.status ?? 1);
`,
    );
  } else {
    await writeFile(
      join(binDir, 'git'),
      `#!/bin/sh
if [ "$1" = "push" ] && [ "$3" = "origin" ]; then
  a=$2; shift 3; set -- push "$a" "$FAKE_REMOTE" "$@"
fi
if [ "$1" = "ls-remote" ] && [ "$2" = "origin" ]; then
  shift 2; set -- ls-remote "$FAKE_REMOTE" "$@"
fi
exec "$FAKE_GIT_PATH" "$@"
`,
      { mode: 0o755 },
    );
  }
  const prState = join(root, '.loop/runs/ss-demo-feature/gh-pr.json');
  const ghLog = join(root, '.loop/runs/ss-demo-feature/gh.log');
  await stubCommand(
    binDir,
    'gh',
    `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const args = process.argv.slice(2);
const [group, action] = args;
const state = process.env.FAKE_PR_STATE;
appendFileSync(process.env.FAKE_GH_LOG, args.join(' ') + '\\n');
if (group === 'auth' && action === 'status') process.exit(0);
if (group === 'pr' && action === 'view') {
  if (existsSync(state)) {
    process.stdout.write(readFileSync(state));
    process.exit(0);
  }
  console.error('no pull requests found');
  process.exit(1);
}
if (group === 'pr' && action === 'create') {
  writeFileSync(state, JSON.stringify({ url: 'https://github.com/example/project/pull/42', number: 42, baseRefName: 'master', headRefOid: execFileSync(process.env.FAKE_GIT_PATH, ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), isDraft: true, state: 'OPEN' }) + '\\n');
  process.exit(0);
}
process.exit(1);
`,
  );
  await stubCommand(
    binDir,
    'claude',
    `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
if (process.argv[2] === '--version') process.exit(0);
const prompt = readFileSync(0, 'utf8');
if (prompt.includes('documentation-as-built')) {
  writeFileSync('docs-as-built.md', '# as built\\n');
  execFileSync(process.env.FAKE_GIT_PATH, ['add', 'docs-as-built.md']);
  execFileSync(process.env.FAKE_GIT_PATH, ['commit', '-m', 'docs: reconcile fixture documentation']);
} else if (prompt.includes('Take on the role of a senior developer')) {
  writeFileSync(process.env.FIXTURE_VERDICT_PATH, JSON.stringify({ verdict: 'APPROVED', blocking: [], nits: [], summary: 'documentation is covered' }));
} else if (prompt.includes('Write ' + String.fromCharCode(96)) && prompt.includes('pr.md')) {
  writeFileSync(process.env.FIXTURE_PR_PATH, 'Title: Fixture description\\n\\nThe description is ready.\\n');
} else {
  writeFileSync('implemented.txt', 'implemented\\n');
  execFileSync(process.env.FAKE_GIT_PATH, ['add', 'implemented.txt']);
  execFileSync(process.env.FAKE_GIT_PATH, ['commit', '-m', 'feat: implement fixture']);
}
`,
  );

  const originalPath = process.env.PATH;
  const originalVerdictPath = process.env.FIXTURE_VERDICT_PATH;
  const originalPrPath = process.env.FIXTURE_PR_PATH;
  const originalPrState = process.env.FAKE_PR_STATE;
  const originalGhLog = process.env.FAKE_GH_LOG;
  const originalGitPath = process.env.FAKE_GIT_PATH;
  const originalRemote = process.env.FAKE_REMOTE;
  const original = console.log;
  console.log = () => {};
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  process.env.FIXTURE_VERDICT_PATH = join(root, '.loop/runs/ss-demo-feature/verdict-round-1.json');
  process.env.FIXTURE_PR_PATH = join(root, '.loop/runs/ss-demo-feature/pr.md');
  process.env.FAKE_PR_STATE = prState;
  process.env.FAKE_GH_LOG = ghLog;
  process.env.FAKE_GIT_PATH = realGitPath;
  process.env.FAKE_REMOTE = remoteRepo;
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    process.env.PATH = originalPath;
    if (originalVerdictPath === undefined) delete process.env.FIXTURE_VERDICT_PATH;
    else process.env.FIXTURE_VERDICT_PATH = originalVerdictPath;
    if (originalPrPath === undefined) delete process.env.FIXTURE_PR_PATH;
    else process.env.FIXTURE_PR_PATH = originalPrPath;
    if (originalPrState === undefined) delete process.env.FAKE_PR_STATE;
    else process.env.FAKE_PR_STATE = originalPrState;
    if (originalGhLog === undefined) delete process.env.FAKE_GH_LOG;
    else process.env.FAKE_GH_LOG = originalGhLog;
    if (originalGitPath === undefined) delete process.env.FAKE_GIT_PATH;
    else process.env.FAKE_GIT_PATH = originalGitPath;
    if (originalRemote === undefined) delete process.env.FAKE_REMOTE;
    else process.env.FAKE_REMOTE = originalRemote;
    console.log = original;
  }

  assert.equal(summary.stalled, null);
  const manifest = JSON.parse(await readFile(join(summary.runDir, 'manifest.json'), 'utf8'));
  assert.deepEqual(
    manifest.phases.map((entry) => entry.phase),
    ['implement', 'docs', 'gate', 'review', 'pr-description', 'publish'],
  );
  const gate = manifest.phases.find((entry) => entry.phase === 'gate');
  const review = manifest.phases.find((entry) => entry.phase === 'review');
  const description = manifest.phases.find((entry) => entry.phase === 'pr-description');
  const publishPhase = manifest.phases.find((entry) => entry.phase === 'publish');
  assert.equal(gate.outputSha, review.verdict.sha);
  assert.equal(description.status, 'completed');
  assert.equal(description.artifacts.includes('pr.md'), true);
  assert.equal(
    await readFile(join(summary.runDir, 'pr.md'), 'utf8'),
    'Title: Fixture description\n\nThe description is ready.\n',
  );
  assert.equal(await git(remoteRepo, 'rev-parse', 'refs/heads/feat/ss-demo-feature'), review.verdict.sha);
  assert.deepEqual(publishPhase.pullRequest, {
    url: 'https://github.com/example/project/pull/42',
    number: 42,
    baseRefName: 'master',
    headRefOid: review.verdict.sha,
    state: 'OPEN',
    isDraft: true,
  });
  assert.equal(publishPhase.remoteSha, review.verdict.sha);
  assert.deepEqual(summary.pullRequest, publishPhase.pullRequest);
  assert.equal(summary.prUrl, publishPhase.prUrl);
  assert.match(await readFile(ghLog, 'utf8'), /pr create/);
});
