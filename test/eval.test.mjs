import { fastProcessIdentityEnv } from './fast-process-identity.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { formatEvalSummaryTable, formatEvalTable, runEval, runEvalCell, summarizeEval } from '../src/eval.mjs';

const exec = promisify(execFile);

// A fake "approve everything" engine: it recognizes the review phase by the
// verdict-file marker every review prompt contains, and otherwise applies
// `task.fix` (files + a commit message) as if it were the implement phase.
// This lets the harness be exercised end-to-end without a real model.
function fakeEngineConfigSource(task) {
  const script = `
const { writeFileSync, mkdirSync } = require('node:fs');
const { dirname, join } = require('node:path');
const { execFileSync } = require('node:child_process');
const prompt = process.argv[1];
const marker = 'write this JSON to';
if (prompt.includes(marker)) {
  const path = prompt.slice(prompt.indexOf(marker)).split('\\\`')[1];
  writeFileSync(path, JSON.stringify({ verdict: 'APPROVED', blocking: [] }));
} else {
  const files = ${JSON.stringify(task.fix.files)};
  console.log('fake agent progress');
  for (const rel of Object.keys(files)) {
    const full = join(process.cwd(), rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, files[rel]);
  }
  execFileSync('git', ['add', '--', ...Object.keys(files)]);
  execFileSync('git', ['commit', '-m', ${JSON.stringify(task.fix.message)}]);
}
`;
  return `import './greet.js';
export default {
  gate: ${JSON.stringify(task.gate ?? [])},
  worktrees: false,
  phases: ['implement', 'gate', 'review'],
  adapters: {
    fake: {
      command: ({ prompt }) => ({
        command: ${JSON.stringify(process.execPath)},
        args: ['-e', ${JSON.stringify(script)}, prompt],
      }),
    },
  },
  engines: { default: 'fake' },
};
`;
}

const fakeEngineConfig = { name: 'fake-engine', configSource: fakeEngineConfigSource };

async function silently(fn) {
  const originalLog = console.log;
  const originalExitCode = process.exitCode;
  console.log = () => {};
  try {
    return await fn();
  } finally {
    console.log = originalLog;
    process.exitCode = originalExitCode;
  }
}

const correctTask = {
  id: 'greet-correct',
  files: {
    '.gitignore': '# task-owned ignore rules\n',
    'greet.js': 'module.exports = () => "TODO";\n',
    'gate-check.js': `
const greet = require('./greet.js');
if (typeof greet() !== 'string' || greet().length === 0) process.exit(1);
`,
    'hidden-check.js': `
const greet = require('./greet.js');
if (greet() !== 'hello') process.exit(1);
`,
  },
  task: 'Make greet.js return "hello".',
  gate: ['node gate-check.js'],
  heldOutCheck: [
    'node hidden-check.js',
    {
      argv: [
        process.execPath,
        '-e',
        `if (require('node:child_process').execFileSync('git', ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'], {encoding: 'utf8'}).trim() !== 'greet.js') process.exit(1)`,
      ],
    },
    { posix: 'test -f greet.js', cmd: 'if not exist greet.js exit /b 1' },
  ],
  fix: { files: { 'greet.js': 'module.exports = () => "hello";\n' }, message: 'feat: implement greet' },
};

const escapedDefectTask = {
  ...correctTask,
  id: 'greet-escaped-defect',
  // Satisfies the visible gate (non-empty string) but not the held-out check
  // (must equal "hello") — the review still approves it.
  fix: { files: { 'greet.js': 'module.exports = () => "nope";\n' }, message: 'feat: implement greet (wrong)' },
};

test('runEvalCell runs a task through the loop and reports completion, cost, and rounds', async () => {
  const result = await silently(() => runEvalCell({ task: correctTask, config: fakeEngineConfig }));
  assert.equal(result.task, 'greet-correct');
  assert.equal(result.config, 'fake-engine');
  assert.equal(result.completed, true, result.error ?? result.stalled?.reason);
  assert.equal(result.escapedDefect, false);
  assert.equal(result.roundsToConverge, 1);
  assert.match(result.approvedSha, /^[0-9a-f]{40}$/);
  assert.equal(typeof result.durationMs, 'number');
  const { worktree } = JSON.parse(await readFile(result.snapshotPath, 'utf8'));
  const git = async (...args) => (await exec('git', args, { cwd: worktree })).stdout.trim();
  assert.equal(await git('rev-parse', 'feat/greet-correct'), result.approvedSha);
  assert.equal(await git('rev-parse', 'master'), await git('rev-parse', 'feat/greet-correct^'));
  assert.match(await git('show', 'master:greet.js'), /TODO/);
});

test('aloop-eval --json keeps run progress and summaries off stdout, including quiet cells', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'aloop-eval-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const spec = join(dir, 'spec.mjs');
  const task = { ...correctTask, files: { ...correctTask.files, 'loop.config.mjs': 'export default {};' } };
  await writeFile(
    spec,
    `
    ${fakeEngineConfigSource.toString()}
    export const corpus = [${JSON.stringify(task)}];
    export const matrix = [
      { name: 'plain', configSource: fakeEngineConfigSource },
      { name: 'quiet', configSource: fakeEngineConfigSource, runArgs: { quiet: true } }
    ];
  `,
  );
  const cli = fileURLToPath(new URL('../bin/eval.mjs', import.meta.url));
  const { stdout, stderr } = await exec(process.execPath, [cli, spec, '--json'], { env: fastProcessIdentityEnv() });
  const { results, summaries } = JSON.parse(stdout);
  assert.deepEqual(
    results.map(({ completed }) => completed),
    [true, true],
  );
  assert.deepEqual(
    summaries.map(({ config }) => config),
    ['plain', 'quiet'],
  );
  assert.match(stderr, /fake agent progress/);
  assert.match(stderr, /output\s+: quiet/);
  assert.equal(stderr.match(/Pipeline finished/g)?.length, 2);
});

test('runEvalCell detects an escaped defect via the held-out check', async () => {
  const result = await silently(() => runEvalCell({ task: escapedDefectTask, config: fakeEngineConfig }));
  assert.equal(result.completed, true, 'the loop still approves the change');
  assert.equal(result.escapedDefect, true, 'the hidden check catches what the gate/review missed');
});

test('runEvalCell uses the configured shell for held-out string checks', async () => {
  const task = {
    id: 'configured-shell',
    files: { 'check.cjs': 'const valid = true;\n' },
    gate: ['check.cjs'],
    heldOutCheck: ['check.cjs'],
  };
  // Node's -c validates a script file. The default shell cannot evaluate this
  // bare relative filename as a command.
  const config = { name: 'node-shell', phases: ['gate'], configExtra: { shell: process.execPath } };
  const result = await silently(() => runEvalCell({ task, config }));
  assert.equal(result.completed, true, result.error ?? result.stalled?.reason);
  assert.equal(result.escapedDefect, false);
});

test('runEvalCell records an invalid config error and reports an incomplete cell', async () => {
  const config = {
    name: 'invalid-config',
    configSource: "export default { phases: ['not-a-phase'] };\n",
  };
  const task = { id: 'broken-config', files: { 'README.md': '# fixture\n' } };
  const result = await silently(() => runEvalCell({ task, config }));
  assert.deepEqual(result, {
    task: 'broken-config',
    config: 'invalid-config',
    completed: false,
    stalled: null,
    escapedDefect: null,
    roundsToConverge: null,
    cost: null,
    durationMs: null,
    approvedSha: null,
    runDir: null,
    snapshotPath: null,
    error: 'Unknown phase "not-a-phase"; define it as an object to add a custom phase.',
  });
});

test('runEval sweeps a corpus x matrix and summarizeEval aggregates per config', async () => {
  const results = await silently(() =>
    runEval({
      corpus: [correctTask, escapedDefectTask],
      matrix: [fakeEngineConfig],
    }),
  );
  assert.equal(results.length, 2);
  assert.deepEqual(results.map((cell) => cell.task).sort(), ['greet-correct', 'greet-escaped-defect']);

  const summaries = summarizeEval(results);
  assert.equal(summaries.length, 1);
  const [summary] = summaries;
  assert.equal(summary.config, 'fake-engine');
  assert.equal(summary.cells, 2);
  assert.equal(summary.completionRate, 1);
  assert.equal(summary.escapedDefectRate, 0.5);

  const table = formatEvalTable(results);
  assert.match(table, /TASK\tCONFIG\tCOMPLETED\tESCAPED_DEFECT\tROUNDS\tCOST\tDURATION_MS/);
  assert.match(table, /greet-correct\tfake-engine\ttrue\tfalse/);
  assert.match(table, /greet-escaped-defect\tfake-engine\ttrue\ttrue/);

  const summaryTable = formatEvalSummaryTable(summaries);
  assert.match(
    summaryTable,
    /CONFIG\tCELLS\tCOMPLETION_RATE\tESCAPED_DEFECT_RATE\tAVG_ROUNDS\tTOTAL_COST\tTOTAL_DURATION_MS/,
  );
  assert.match(summaryTable, /fake-engine\t2\t1\t0\.5/);
});

async function generatedConfigBody(result) {
  const configPath = join(dirname(dirname(dirname(result.runDir))), 'loop.config.mjs');
  return JSON.parse((await readFile(configPath, 'utf8')).replace(/^export default /, '').replace(/;\n?$/, ''));
}

test('runEvalCell default config builds gate and phases from the task', async (t) => {
  const baseDir = await mkdtemp(join(tmpdir(), 'aloop-eval-defaults-'));
  t.after(() => rm(baseDir, { recursive: true, force: true }));
  const task = {
    id: 'task-defaults',
    files: { 'README.md': '# fixture\n' },
    task: 'Do nothing.',
    phases: ['gate'],
    gate: ['node -e "process.exit(0)"'],
  };
  const result = await silently(() =>
    runEvalCell({ task, config: { name: 'task-defaults', runArgs: { dryRun: true } }, baseDir }),
  );
  assert.equal(result.completed, true, result.error ?? result.stalled?.reason);
  assert.deepEqual(await generatedConfigBody(result), {
    gate: ['node -e "process.exit(0)"'],
    worktrees: false,
    phases: ['gate'],
    engines: { default: 'claude' },
  });
});

test('runEvalCell default config tolerates a task without gate and applies config extra overrides', async (t) => {
  const baseDir = await mkdtemp(join(tmpdir(), 'aloop-eval-no-gate-'));
  t.after(() => rm(baseDir, { recursive: true, force: true }));
  const gate = [{ argv: [process.execPath, '-e', 'process.exit(0)'] }];
  const task = {
    id: 'no-gate',
    files: { 'README.md': '# fixture\n' },
    task: 'Do nothing.',
  };
  const result = await silently(() =>
    runEvalCell({
      task,
      config: { name: 'no-gate', phases: ['gate'], configExtra: { gate }, runArgs: { dryRun: true } },
      baseDir,
    }),
  );
  assert.equal(result.completed, true, result.error ?? result.stalled?.reason);
  assert.deepEqual(await generatedConfigBody(result), {
    gate,
    worktrees: false,
    phases: ['gate'],
    engines: { default: 'claude' },
  });
});

test('runEvalCell default config falls back to the default phase list', async (t) => {
  const baseDir = await mkdtemp(join(tmpdir(), 'aloop-eval-default-phases-'));
  t.after(() => rm(baseDir, { recursive: true, force: true }));
  const task = {
    id: 'default-phase-list',
    files: { 'README.md': '# fixture\n' },
    task: 'Do nothing.',
    gate: ['node -e "process.exit(0)"'],
  };
  const result = await silently(() =>
    runEvalCell({ task, config: { name: 'default-phase-list', runArgs: { dryRun: true } }, baseDir }),
  );
  assert.equal(result.completed, true, result.error ?? result.stalled?.reason);
  assert.deepEqual(await generatedConfigBody(result), {
    gate: ['node -e "process.exit(0)"'],
    worktrees: false,
    phases: ['implement', 'gate', 'review'],
    engines: { default: 'claude' },
  });
});
