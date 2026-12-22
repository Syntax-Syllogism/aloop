import './fast-process-identity.mjs';
import { stubCommand, realGit } from './stub-command.mjs';
import { appendFile, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { parseLoopArgs, runOperationalCommand as runCliOperationalCommand } from '../bin/loop.mjs';
import { defaults, loadConfig, loadRunsDir } from '../src/config.mjs';
import {
  adapterFor,
  agentForPhase,
  createJsonlRenderer,
  resolvePhaseAgent,
  renderAgyEvent,
  renderClaudeEvent,
  renderGeminiEvent,
} from '../src/adapters.mjs';
import {
  interpolate,
  loadTemplate,
  packagePresets,
  packagePrompts,
  renderPrompt,
  resolvePresetPromptDir,
} from '../src/prompts.mjs';
import { parseVerdict, formatFindings, readVerdict } from '../src/verdict.mjs';
import { hashConfig, hashText } from '../src/manifest.mjs';
import { computeAggregateMetrics, computeRunMetrics } from '../src/metrics.mjs';
import {
  getAggregateMetrics,
  getRunStatus,
  init as initScaffold,
  listRunStatuses,
  resolveRunsDir,
} from '../src/operations.mjs';
import { slugFor, RunState } from '../src/state.mjs';
import { publish } from '../src/publish.mjs';
import { runLoop, buildTaskContext } from '../src/pipeline.mjs';
import { APPROVED } from '../src/verdict.mjs';
import { git, repoFixture, openFixtureState } from './loop-fixtures.mjs';

const exec = promisify(execFile);

test('phase engine entries validate effort after inheritance', async () => {
  const { root } = await repoFixture({
    config: `export default {
  engines: { default: { name: 'agy' }, docs: { effort: 'xhigh' } },
  phases: ['docs'],
};
`,
  });
  const config = await loadConfig(root);
  assert.throws(() => agentForPhase(config, 'docs'), /does not support effort "xhigh"/);
});

test('specialized reviewers inherit their resolved review engine', async () => {
  const { root } = await repoFixture({
    config: `export default {
  engines: {
    default: { name: 'claude', model: 'default-model', effort: 'high' },
    review: { name: 'claude', model: 'review-model' },
    'review-security': { effort: 'low' },
  },
  reviewRoles: ['security'],
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
};
`,
  });
  const config = await loadConfig(root);
  const security = config.resolvedPhases.find((phase) => phase.name === 'review').reviewers[0];
  assert.deepEqual(agentForPhase(config, 'review'), { name: 'claude', model: 'review-model', effort: 'high' });
  assert.deepEqual(resolvePhaseAgent(config, security), { name: 'claude', model: 'review-model', effort: 'low' });
});

test('engine keys reject typos and non-agent phases while inactive known keys warn', async () => {
  const typo = await repoFixture({
    config:
      "export default { engines: { default: 'claude', implment: 'codex' }, gate: [{ argv: ['node', '-e', 'process.exit(0)'] }] };\n",
  });
  await assert.rejects(loadConfig(typo.root), /Unknown engines key "implment"\. Valid keys: default,/);

  const nonAgent = await repoFixture({
    config:
      "export default { engines: { default: 'claude', gate: 'codex' }, gate: [{ argv: ['node', '-e', 'process.exit(0)'] }] };\n",
  });
  await assert.rejects(loadConfig(nonAgent.root), /engines\.gate has no effect/);

  const inactive = await repoFixture({
    config: "export default { engines: { default: 'claude', docs: { model: 'cheap' } }, phases: ['implement'] };\n",
  });
  const original = console.error;
  const warnings = [];
  console.error = (line) => warnings.push(String(line));
  try {
    await loadConfig(inactive.root);
  } finally {
    console.error = original;
  }
  assert.deepEqual(warnings, ['engines.docs is set but "docs" is not in this run\'s phases; ignoring it.']);
});

test('engine entries reject unknown fields and a partial default', async () => {
  const unknownField = await repoFixture({
    config:
      "export default { engines: { default: 'claude', docs: { modle: 'cheap' } }, gate: [{ argv: ['node', '-e', 'process.exit(0)'] }] };\n",
  });
  await assert.rejects(loadConfig(unknownField.root), /Engine "docs" has unknown field "modle"/);

  const partialDefault = await repoFixture({
    config:
      "export default { engines: { default: { model: 'cheap' } }, gate: [{ argv: ['node', '-e', 'process.exit(0)'] }] };\n",
  });
  await assert.rejects(loadConfig(partialDefault.root), /Engine "default" is missing a non-empty name/);
});

test('CLI default model reaches partial phase entries and dry-run prints resolved engines', async () => {
  const { root, workItem } = await repoFixture({
    config: `export default {
  engines: { default: { name: 'claude', effort: 'high' }, docs: { effort: 'low' } },
  phases: ['implement', 'docs'],
  worktrees: false,
};
`,
  });
  const original = console.log;
  const lines = [];
  console.log = (line) => lines.push(String(line));
  try {
    await runLoop({ args: { taskFile: workItem, cwd: root, model: 'override-model', dryRun: true, yes: true } });
  } finally {
    console.log = original;
  }
  assert.match(lines.join('\n'), /engines\s+: implement\s+claude model=override-model effort=high/);
  assert.match(lines.join('\n'), /\s+docs\s+claude model=override-model effort=low/);
});

test('loadConfig rejects unsupported engine effort combinations', async () => {
  const { root } = await repoFixture({
    config: `export default {
  engines: { default: { name: 'agy', effort: 'xhigh' } },
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
};
`,
  });
  await assert.rejects(loadConfig(root), /does not support effort "xhigh"/);
});

test('loadConfig accepts a custom adapter and its dry-run command is rendered', async () => {
  const { root, workItem } = await repoFixture({
    config: `export default {
  adapters: {
    mytool: {
      command({ prompt, cwd, addDirs, agent = {} }) {
        const args = ['run', prompt, '--cwd', cwd];
        if (agent.model) args.push('--model', agent.model);
        if (agent.effort) args.push('--effort', agent.effort);
        for (const dir of addDirs) args.push('--add-dir', dir);
        return { command: 'mytool', args };
      },
    },
  },
  engines: { default: { name: 'mytool', model: 'custom-model', effort: 'custom-effort' } },
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['implement'],
  worktrees: false,
};
`,
  });
  const config = await loadConfig(root);
  assert.equal(config.engines.default.name, 'mytool');
  assert.equal(adapterFor('mytool', config.adapters), config.adapters.mytool);

  const original = console.log;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  try {
    await runLoop({ args: { taskFile: workItem, cwd: root, dryRun: true, yes: true } });
  } finally {
    console.log = original;
  }
  assert.match(lines.join('\n'), /would run: "mytool" "run"/);
  assert.match(lines.join('\n'), /"--cwd"/);
  assert.match(lines.join('\n'), /"--model" "custom-model"/);
  assert.match(lines.join('\n'), /"--effort" "custom-effort"/);
});

test('a normal agent phase honors retry.maxAttempts', async () => {
  const attemptScript = `
const fs = require('node:fs');
const path = 'attempts';
const attempt = fs.existsSync(path) ? Number(fs.readFileSync(path, 'utf8')) + 1 : 1;
const state = JSON.parse(fs.readFileSync('.loop/runs/ss-demo-feature/state.json', 'utf8'));
if (state.currentPhase !== 'recoverable') process.exit(2);
fs.appendFileSync('attempt-starts', state.phaseStartedAt + '\\n');
fs.writeFileSync(path, String(attempt));
if (attempt < 2) process.exit(1);
`;
  const { root, workItem } = await repoFixture({
    config: `export default {
  adapters: {
    mytool: {
      command({ prompt }) {
        return { command: process.execPath, args: ['-e', ${JSON.stringify(attemptScript)}, prompt] };
      },
    },
  },
  engines: { default: 'mytool' },
  phases: [{ name: 'recoverable', kind: 'agent', prompt: 'docs', permissions: ['write-worktree'], retry: { maxAttempts: 2 } }],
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

  assert.equal(summary.stalled, null);
  assert.equal(await readFile(join(root, 'attempts'), 'utf8'), '2');
  const starts = (await readFile(join(root, 'attempt-starts'), 'utf8')).trim().split('\n');
  assert.equal(new Date(starts[0]).toISOString(), starts[0]);
  assert.equal(starts[0], starts[1]);
  const saved = JSON.parse(await readFile(join(summary.runDir, 'state.json'), 'utf8'));
  assert.equal(saved.currentPhase, 'recoverable');
});

test('a verdict phase honors retry.maxAttempts independently of maxRounds', async () => {
  const verdictScript = `
const fs = require('node:fs');
const path = require('node:path');
const prompt = process.argv[1];
const verdictPath = prompt.match(/write this JSON to \`([^\`]+)\`/)[1];
const attemptsPath = path.join(path.dirname(verdictPath), 'verdict-attempts');
const attempt = fs.existsSync(attemptsPath) ? Number(fs.readFileSync(attemptsPath, 'utf8')) + 1 : 1;
fs.writeFileSync(attemptsPath, String(attempt));
if (attempt < 2) process.exit(1);
fs.writeFileSync(verdictPath, JSON.stringify({ verdict: 'APPROVED', blocking: [] }));
`;
  const { root, workItem } = await repoFixture({
    config: `export default {
  adapters: {
    mytool: {
      command({ prompt }) {
        return { command: process.execPath, args: ['-e', ${JSON.stringify(verdictScript)}, prompt] };
      },
    },
  },
  engines: { default: 'mytool' },
  phases: [{ name: 'review', kind: 'agent', verdict: true, repair: [], maxRounds: 1, retry: { maxAttempts: 2 } }],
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

  assert.equal(summary.stalled, null);
  assert.equal(summary.phases[0].rounds, 1);
  assert.equal(await readFile(join(summary.runDir, 'verdict-attempts'), 'utf8'), '2');
});

test('a publish retry budget bounds push and PR attempts', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-publish-retry-trees-'));
  const attemptsPath = join(await mkdtemp(join(tmpdir(), 'loop-publish-retry-')), 'attempts');
  const { root, workItem } = await repoFixture({
    config: `
import { appendFile } from 'node:fs/promises';

const backend = {
  async precheck() {},
  async view() { return null; },
  async create() {
    await appendFile(process.env.PUBLISH_ATTEMPTS, 'create\\n');
    throw new Error('transient publish failure');
  },
  async update() {},
};

export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  remote: 'origin',
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
  publish: { backend, draft: true },
  phases: ['gate', 'review', 'pr-description', { name: 'publish', retry: { maxAttempts: 2 } }],
};
`,
  });
  const remoteRepo = await mkdtemp(join(tmpdir(), 'loop-publish-retry-remote-'));
  await git(remoteRepo, 'init', '--bare');
  await git(root, 'remote', 'add', 'origin', remoteRepo);

  const binDir = await mkdtemp(join(tmpdir(), 'loop-publish-retry-bin-'));
  const realGitPath = await realGit();
  if (process.platform === 'win32') {
    await stubCommand(
      binDir,
      'git',
      `import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'push') appendFileSync(process.env.PUBLISH_ATTEMPTS, 'push\\n');
const result = spawnSync(process.env.REAL_GIT, args, { stdio: 'inherit' });
process.exit(result.status ?? 1);
`,
    );
  } else {
    // A shell stub records pushes while forwarding every git call to the real
    // binary. Node stubs would pay interpreter startup on each of the dozens of
    // git calls a run makes.
    await writeFile(
      join(binDir, 'git'),
      `#!/bin/sh
if [ "$1" = "push" ]; then
  echo push >> "$PUBLISH_ATTEMPTS"
fi
exec "$REAL_GIT" "$@"
`,
      { mode: 0o755 },
    );
  }
  await stubCommand(
    binDir,
    'claude',
    `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
if (process.argv[2] === '--version') process.exit(0);
const prompt = readFileSync(0, 'utf8');
if (prompt.includes('Take on the role of a senior developer')) {
  writeFileSync(process.env.FIXTURE_VERDICT_PATH, JSON.stringify({ verdict: 'APPROVED', blocking: [], nits: [] }));
} else if (prompt.includes('Write ' + String.fromCharCode(96)) && prompt.includes('pr.md')) {
  writeFileSync(process.env.FIXTURE_PR_PATH, 'Title: Retry fixture\\n\\nThe description is ready.\\n');
}
`,
  );

  const originalPath = process.env.PATH;
  const originalAttempts = process.env.PUBLISH_ATTEMPTS;
  const originalRealGit = process.env.REAL_GIT;
  const originalVerdictPath = process.env.FIXTURE_VERDICT_PATH;
  const originalPrPath = process.env.FIXTURE_PR_PATH;
  const originalExitCode = process.exitCode;
  const original = console.log;
  console.log = () => {};
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  process.env.PUBLISH_ATTEMPTS = attemptsPath;
  process.env.REAL_GIT = realGitPath;
  process.env.FIXTURE_VERDICT_PATH = join(root, '.loop/runs/ss-demo-feature/verdict-round-1.json');
  process.env.FIXTURE_PR_PATH = join(root, '.loop/runs/ss-demo-feature/pr.md');
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    process.env.PATH = originalPath;
    if (originalAttempts === undefined) delete process.env.PUBLISH_ATTEMPTS;
    else process.env.PUBLISH_ATTEMPTS = originalAttempts;
    if (originalRealGit === undefined) delete process.env.REAL_GIT;
    else process.env.REAL_GIT = originalRealGit;
    if (originalVerdictPath === undefined) delete process.env.FIXTURE_VERDICT_PATH;
    else process.env.FIXTURE_VERDICT_PATH = originalVerdictPath;
    if (originalPrPath === undefined) delete process.env.FIXTURE_PR_PATH;
    else process.env.FIXTURE_PR_PATH = originalPrPath;
    process.exitCode = originalExitCode;
    console.log = original;
  }

  assert.equal(summary.stalled.phase, 'publish');
  const attempts = (await readFile(attemptsPath, 'utf8')).trim().split('\n');
  assert.deepEqual(attempts, ['push', 'create', 'push', 'create']);
});

test('a verdict retry cannot consume an artifact from a failed attempt', async () => {
  const verdictScript = `
const fs = require('node:fs');
const { dirname, join } = require('node:path');
const prompt = process.argv[1];
const verdictPath = prompt.match(/write this JSON to \`([^\`]+)\`/)[1];
const path = join(dirname(verdictPath), 'verdict-attempts');
const attempt = fs.existsSync(path) ? Number(fs.readFileSync(path, 'utf8')) + 1 : 1;
fs.writeFileSync(path, String(attempt));
if (attempt === 1) {
  fs.writeFileSync(verdictPath, JSON.stringify({ verdict: 'APPROVED', blocking: [] }));
  process.exit(1);
}
`;
  const { root, workItem } = await repoFixture({
    config: `export default {
  adapters: {
    mytool: {
      command({ prompt }) {
        return { command: process.execPath, args: ['-e', ${JSON.stringify(verdictScript)}, prompt] };
      },
    },
  },
  engines: { default: 'mytool' },
  phases: [{ name: 'review', kind: 'agent', verdict: true, repair: [], maxRounds: 1, retry: { maxAttempts: 2 } }],
  worktrees: false,
};
`,
  });
  const original = console.log;
  console.log = () => {};
  try {
    await assert.rejects(runLoop({ args: { taskFile: workItem, cwd: root, yes: true } }), /did not write a verdict/);
  } finally {
    console.log = original;
  }

  assert.equal(await readFile(join(root, '.loop/runs/ss-demo-feature', 'verdict-attempts'), 'utf8'), '2');
});

test('custom adapters without efforts accept any configured effort', async () => {
  const { root } = await repoFixture({
    config: `export default {
  adapters: { mytool: { command: () => ({ command: 'mytool', args: [] }) } },
  engines: { default: { name: 'mytool', effort: 'custom-effort' } },
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
};
`,
  });
  const config = await loadConfig(root);
  assert.equal(config.engines.default.effort, 'custom-effort');
});

test('custom adapter efforts reject unsupported values', async () => {
  const { root } = await repoFixture({
    config: `export default {
  adapters: { mytool: { command: () => ({ command: 'mytool', args: [] }), efforts: ['fast', 'slow'] } },
  engines: { default: { name: 'mytool', effort: 'custom-effort' } },
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
};
`,
  });
  await assert.rejects(
    loadConfig(root),
    /Engine "mytool" does not support effort "custom-effort"; expected one of fast, slow/,
  );
});

test('interpolate fills variables and rejects unresolved ones', () => {
  assert.equal(interpolate('branch {{BRANCH}}', { BRANCH: 'feat/x' }), 'branch feat/x');
  assert.throws(() => interpolate('{{BRANCH}} {{MISSING}}', { BRANCH: 'x' }), /unresolved variables: MISSING/);
});

test('preset prompt resolution supports bundled, external, and unset values', async () => {
  const bundled = await resolvePresetPromptDir('work-item');
  assert.equal(bundled, join(packagePresets, 'work-item', 'prompts'));
  assert.equal(await resolvePresetPromptDir(''), null);
  assert.equal(await resolvePresetPromptDir('   '), null);
  await assert.rejects(
    resolvePresetPromptDir('missing'),
    /Unknown preset "missing"\. Available: maintenance-bot, work-item/,
  );

  const root = await mkdtemp(join(tmpdir(), 'loop-preset-'));
  await mkdir(join(root, 'preset', 'prompts'), { recursive: true });
  assert.equal(await resolvePresetPromptDir('./preset', { cwd: root }), join(root, 'preset', 'prompts'));
  await assert.rejects(resolvePresetPromptDir('./missing', { cwd: root }), /Preset directory has no prompts/);
});

test('loadTemplate searches project overrides, preset overrides, then packaged prompts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'loop-prompt-chain-'));
  const project = join(root, 'project');
  const preset = join(root, 'preset');
  await mkdir(project);
  await mkdir(preset);
  await writeFile(join(project, 'implement.md'), 'project');
  await writeFile(join(preset, 'docs.md'), 'preset');

  assert.equal((await loadTemplate('implement', { promptDirs: [project, preset] })).body, 'project');
  assert.equal((await loadTemplate('docs', { promptDirs: [project, preset] })).body, 'preset');
  assert.equal(
    (await loadTemplate('review', { promptDirs: [project, preset] })).path,
    join(packagePrompts, 'review.md'),
  );
});

test('default prompts render cleanly for every task input mode', async () => {
  const promptNames = [
    'implement',
    'review',
    'review-security',
    'review-api',
    'review-tests',
    'address',
    'docs',
    'evidence',
    'pr-description',
  ];
  const taskModes = [
    { task: 'Do the inline task.', taskFile: null },
    { task: null, taskFile: '/plans/example.md' },
    { task: null, taskFile: null },
  ];

  for (const { task, taskFile } of taskModes) {
    const variables = {
      TASK: task ?? '',
      TASK_FILE: taskFile ?? '',
      TASK_NAME: 'example',
      TASK_DIR: '/plans',
      TASK_CONTEXT: buildTaskContext({ task, taskFile }),
      BRANCH: 'feat/example',
      BASE_BRANCH: 'master',
      REPO: '/repo',
      RUN_DIR: '/repo/.loop/runs/example',
      REMOTE: 'origin',
      GATE_COMMANDS: 'npm test',
      UNRESOLVED_FINDINGS: '(none)',
      EVIDENCE_SUMMARY: '(none)',
      EVIDENCE_TASK: task ?? '',
      EVIDENCE_GUIDANCE: '(none)',
      EVIDENCE_CATALOG: '[]',
      EVIDENCE_DIFF_STAT: '',
      EVIDENCE_DIFF: '',
      ROUND: 1,
      MAX_ROUNDS: 3,
      VERDICT_FILE: '/repo/.loop/runs/example/verdict-round-1.json',
      REVIEW_FILE: '/repo/.loop/runs/example/review-role-round-1.md',
      FINDINGS: '(none)',
      GATE_STATUS: 'passing',
      SINCE_SHA: '(none)',
    };

    for (const name of promptNames) {
      const { prompt } = await renderPrompt(name, variables, { projectPromptDir: '/missing-project-prompts' });
      assert.doesNotMatch(prompt, /\{\{[^}]+\}\}/, `${name} has no unresolved placeholders`);
    }
  }
});

test('default prompts contain no work-item-specific references', async () => {
  const forbidden = /WORK_ITEM|## Code Review|## Changelog|IN PROGRESS|AGENTS\.md|CLAUDE\.md/;
  const promptFiles = (await readdir(packagePrompts)).filter((file) => file.endsWith('.md'));

  assert.deepEqual(promptFiles.sort(), [
    'address.md',
    'docs.md',
    'evidence.md',
    'fix-gate.md',
    'implement.md',
    'pr-description.md',
    'review-api.md',
    'review-security.md',
    'review-tests.md',
    'review.md',
  ]);
  for (const file of promptFiles) {
    const body = await readFile(join(packagePrompts, file), 'utf8');
    assert.doesNotMatch(body, forbidden, `${file} should remain generic`);
  }
});

test('maintenance-bot preset prompts use only placeholders their phase supplies', async () => {
  const promptDir = await resolvePresetPromptDir('maintenance-bot');
  assert.equal(promptDir, join(packagePresets, 'maintenance-bot', 'prompts'));
  const runWide = new Set([
    'TASK',
    'TASK_FILE',
    'TASK_NAME',
    'TASK_DIR',
    'TASK_CONTEXT',
    'BRANCH',
    'BASE_BRANCH',
    'REPO',
    'RUN_DIR',
    'REMOTE',
    'GATE_COMMANDS',
    'UNRESOLVED_FINDINGS',
  ]);
  const placeholders = (body) => new Set([...body.matchAll(/\{\{([A-Z_]+)\}\}/g)].map((match) => match[1]));
  const files = (await readdir(promptDir)).filter((file) => file.endsWith('.md')).sort();
  assert.deepEqual(files, ['address.md', 'fix-gate.md', 'implement.md', 'pr-description.md', 'review.md']);
  for (const file of files) {
    const supplied = placeholders(await readFile(join(packagePrompts, file), 'utf8'));
    if (file === 'review.md') supplied.add('REVIEW_TASK_FILE');
    for (const name of placeholders(await readFile(join(promptDir, file), 'utf8'))) {
      assert.ok(runWide.has(name) || supplied.has(name), `${file} uses {{${name}}}, which its phase does not supply`);
    }
  }
});

test('readVerdict names the file and shows its start when the JSON is invalid', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'aloop-verdict-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'verdict-round-1.json');
  const body = '{\n  \\"verdict\\": \\"APPROVED\\"\n}\n';
  await writeFile(path, body);
  await assert.rejects(readVerdict(path), (/** @type {Error} */ error) => {
    assert.match(error.message, /not valid JSON/);
    assert.ok(error.message.includes(path));
    assert.ok(error.message.includes(`starts with ${JSON.stringify(body)}`));
    return true;
  });
  await assert.rejects(readVerdict(join(dir, 'missing.json')), /did not write a verdict/);
});

test('review prompts tell the reviewer how to write the verdict file safely', async () => {
  for (const file of ['prompts/review.md', 'presets/work-item/prompts/review.md']) {
    const text = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.match(text, /single\s+quoted heredoc/, file);
    assert.match(text, /python -c/, file);
  }
});

test('parseVerdict fails closed on malformed, empty, and unknown verdicts', () => {
  assert.throws(() => parseVerdict('not json'), /not valid JSON/);
  assert.throws(() => parseVerdict('{"verdict":"LGTM"}'), /must be APPROVED or CHANGES_REQUESTED/);
  assert.throws(() => parseVerdict('{"verdict":"CHANGES_REQUESTED","blocking":[]}'), /lists no blocking findings/);
  assert.throws(
    () => parseVerdict('{"verdict":"APPROVED","blocking":[{"issue":"must fix"}]}'),
    /APPROVED.*1 blocking findings/,
  );
});

test('parseVerdict validates blocking and nit finding shapes', () => {
  const malformedFindings = [
    ['{}', /blocking\[0\] is malformed: expected a non-empty issue or summary string/],
    ['{"issue":"valid","file":1}', /blocking\[0\] is malformed: file must be a string/],
    ['{"issue":"valid","line":"1"}', /blocking\[0\] is malformed: line must be a number/],
  ];

  for (const [finding, message] of malformedFindings) {
    assert.throws(
      () => parseVerdict(`{"verdict":"CHANGES_REQUESTED","blocking":[${finding}]}`),
      /** @type {any} */ (message),
    );
  }
  assert.throws(() => parseVerdict('{"verdict":"APPROVED","nits":[[]]}'), /nits\[0\] is malformed: expected an object/);
  assert.throws(
    () => parseVerdict('{"verdict":"APPROVED","blocking":[{}]}'),
    /blocking\[0\] is malformed: expected a non-empty issue or summary string/,
  );
  assert.doesNotThrow(() => parseVerdict('{"verdict":"APPROVED","blocking":[]}'));
});

test('parseVerdict rejects non-array finding collections', () => {
  assert.throws(() => parseVerdict('{"verdict":"APPROVED","blocking":"must fix"}'), /blocking must be an array/);
  assert.throws(() => parseVerdict('{"verdict":"APPROVED","nits":{}}'), /nits must be an array/);
});

test('parseVerdict tolerates a markdown fence around the JSON', () => {
  const parsed = parseVerdict('```json\n{"verdict":"APPROVED","summary":"ok"}\n```');
  assert.equal(parsed.verdict, 'APPROVED');
  assert.equal(parsed.summary, 'ok');
  assert.deepEqual(parsed.blocking, []);
});

test('formatFindings renders file:line citations', () => {
  const text = formatFindings([{ file: 'src/a.ts', line: 4, issue: 'leaks a handle' }]);
  assert.match(text, /src\/a\.ts:4 — leaks a handle/);
  assert.equal(formatFindings([]), '(none)');
});

test('adapters carry prompts and every extra directory without exposing built-in prompts in argv', () => {
  const request = {
    prompt: 'do it',
    cwd: '/w',
    addDirs: ['/runs', '/wiki'],
    timeoutMs: 60000,
    permissions: ['write-worktree'],
  };
  for (const engine of ['claude', 'codex', 'agy', 'gemini']) {
    const { command, args, input } = adapterFor(engine).command(request);
    assert.equal(command, engine);
    // Built-in adapters carry prompts on stdin to dodge Windows command shims.
    assert.ok(args.includes('do it') || input === 'do it', `${engine} passes the prompt`);
    assert.ok(args.includes('/runs') && args.includes('/wiki'), `${engine} passes add-dirs`);
  }
  assert.throws(() => adapterFor('gpt'), /Unsupported engine "gpt".*claude, codex, agy, gemini/);
});

test('only codex on Windows asks the runner to commit for it', () => {
  assert.equal(adapterFor('codex').runnerCommits, process.platform === 'win32');
  for (const engine of ['claude', 'gemini', 'agy']) assert.notEqual(adapterFor(engine).runnerCommits, true);
  assert.throws(
    () => adapterFor('writer', { writer: { runnerCommits: 'yes', command: () => ({ command: 'x', args: [] }) } }),
    /runnerCommits must be a boolean/,
  );
});

test('the codex adapter carries a complete prompt on stdin and preserves writer flags', () => {
  const prompt = 'line one\nline two';
  const result = adapterFor('codex').command({
    prompt,
    cwd: '/worktree',
    addDirs: ['/worktree', '/git-common'],
    permissions: ['write-worktree'],
    agent: { model: 'gpt-6.2', effort: 'high' },
  });

  assert.equal(result.input, prompt);
  assert.equal(
    result.args.some((arg) => arg.includes(prompt)),
    false,
  );
  assert.deepEqual(result.args.slice(0, 6), ['exec', '-', '--sandbox', 'workspace-write', '--cd', '/worktree']);
  assert.ok(result.args.includes('--model') && result.args.includes('gpt-6.2'));
  assert.ok(result.args.includes('model_reasoning_effort="high"'));
  assert.ok(result.args.includes('/worktree') && result.args.includes('/git-common'));
});

test('the claude adapter carries a complete prompt on stdin and preserves writer flags', () => {
  const prompt = 'line one\nline two';
  const result = adapterFor('claude').command({
    prompt,
    cwd: '/worktree',
    addDirs: ['/worktree', '/git-common'],
    permissions: ['write-worktree'],
    agent: { model: 'claude-sonnet', effort: 'high' },
  });

  assert.equal(result.input, prompt);
  assert.equal(
    result.args.some((arg) => arg.includes(prompt)),
    false,
  );
  assert.equal(result.args[0], '-p');
  assert.equal(result.args[result.args.indexOf('--permission-mode') + 1], 'auto');
  assert.equal(result.args[result.args.indexOf('--output-format') + 1], 'stream-json');
  assert.ok(result.args.includes('--verbose'));
  assert.ok(result.args.includes('--model') && result.args.includes('claude-sonnet'));
  assert.ok(result.args.includes('--effort') && result.args.includes('high'));
  assert.ok(result.args.includes('/worktree') && result.args.includes('/git-common'));
});

test('configured adapters override built-ins and unknown errors list configured names', () => {
  const customClaude = { command: () => ({ command: 'custom-claude', args: [] }) };
  assert.equal(adapterFor('claude', { claude: customClaude }), customClaude);
  assert.throws(
    () => adapterFor('missing', { mytool: customClaude }),
    /Unsupported engine "missing".*claude, codex, agy, gemini, opencode, mytool/,
  );
});

test('configured adapters reject malformed command and effort definitions', () => {
  assert.throws(() => adapterFor('broken', { broken: {} }), /Invalid adapter "broken".*command function/);
  assert.throws(
    () => adapterFor('broken', { broken: { command: () => ({ command: 'broken', args: [] }), efforts: ['ok', 1] } }),
    /Invalid adapter "broken".*efforts must be an array of strings/,
  );
});

test('adapters emit the configured model and engine-specific effort option', () => {
  const request = { prompt: 'do it', cwd: '/w', addDirs: [], agent: { model: 'chosen-model', effort: 'high' } };
  const claude = adapterFor('claude').command(request).args;
  assert.deepEqual(claude.slice(-4), ['--model', 'chosen-model', '--effort', 'high']);
  const codex = adapterFor('codex').command(request).args;
  assert.ok(codex.includes('--model') && codex.includes('chosen-model'));
  assert.ok(codex.includes('model_reasoning_effort="high"'));
  const agy = adapterFor('agy').command(request).args;
  assert.ok(agy.includes('--model') && agy.includes('chosen-model'));
  assert.ok(agy.includes('--effort') && agy.includes('high'));
});

test('the claude adapter asks for a streaming format so a long phase stays watchable', () => {
  const args = adapterFor('claude').command({
    prompt: 'do it',
    cwd: '/w',
    addDirs: [],
    permissions: ['write-worktree'],
  }).args;
  assert.ok(args.includes('--output-format') && args.includes('stream-json'), 'streams events');
  assert.ok(args.includes('--verbose'), 'stream-json needs verbose to emit every event');
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'auto', 'a non-interactive run cannot answer a prompt');
  assert.equal(args.includes('text'), false, 'text output withholds every byte until exit');
});

test('built-in adapters map read-only permissions to their safest modes', () => {
  const claude = adapterFor('claude').command({
    prompt: 'do it',
    cwd: '/w',
    addDirs: [],
    permissions: ['read-only'],
  }).args;
  assert.equal(claude[claude.indexOf('--permission-mode') + 1], 'plan');

  const codex = adapterFor('codex').command({
    prompt: 'do it',
    cwd: '/w',
    addDirs: [],
    permissions: ['read-only'],
  }).args;
  assert.equal(codex[codex.indexOf('--sandbox') + 1], 'read-only');

  const agy = adapterFor('agy').command({ prompt: 'do it', cwd: '/w', addDirs: [], permissions: ['read-only'] }).args;
  assert.equal(agy[agy.indexOf('--mode') + 1], 'plan');
  assert.equal(agy.includes('--dangerously-skip-permissions'), false);

  const gemini = adapterFor('gemini').command({
    prompt: 'do it',
    cwd: '/w',
    addDirs: [],
    permissions: ['read-only'],
  }).args;
  assert.equal(gemini[gemini.indexOf('--approval-mode') + 1], 'plan');
  assert.equal(gemini.includes('yolo'), false);
});

test('built-in adapters scope artifact-only writes away from the worktree', () => {
  const request = {
    prompt: 'do it',
    cwd: '/runs/example',
    addDirs: ['/runs/example', '/wiki', '/source-snapshot'],
    readOnlyDirs: ['/worktree/example'],
    permissions: ['read-only'],
    artifactOnly: true,
  };
  const claude = adapterFor('claude').command(request).args;
  assert.equal(claude[claude.indexOf('--permission-mode') + 1], 'auto');
  assert.ok(claude.includes('/source-snapshot'));
  assert.equal(claude.includes('/worktree/example'), false);

  const codex = adapterFor('codex').command(request).args;
  assert.equal(codex[codex.indexOf('--sandbox') + 1], 'workspace-write');
  assert.equal(codex[codex.indexOf('--cd') + 1], '/runs/example');
  assert.ok(codex.includes('/source-snapshot'));
  assert.equal(codex.includes('/worktree/example'), false, 'Codex never gets a writable worktree root');

  const agy = adapterFor('agy').command(request).args;
  assert.equal(agy[agy.indexOf('--mode') + 1], 'accept-edits');
  assert.ok(agy.includes('--dangerously-skip-permissions'));
  assert.ok(agy.includes('/source-snapshot'));
  assert.equal(agy.includes('/worktree/example'), false);

  const gemini = adapterFor('gemini').command(request).args;
  assert.equal(gemini[gemini.indexOf('--approval-mode') + 1], 'yolo');
  assert.ok(gemini.includes('--skip-trust'));
  assert.ok(gemini.includes('/source-snapshot'));
  assert.equal(gemini.includes('/worktree/example'), false);
});

test('a native Codex artifact-only review isolates source reads from worktree writes', async () => {
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  engines: { default: 'codex' },
  phases: ['review'],
  worktrees: false,
};
`,
  });
  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  await stubCommand(
    binDir,
    'codex',
    `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const args = process.argv.slice(2);
if (args[0] === '--version') process.exit(0);
const prompt = process.argv.includes('--version') ? '' : readFileSync(0, 'utf8');
const verdictPath = prompt.slice(prompt.indexOf('write this JSON to')).split(String.fromCharCode(96))[1];
const runDir = dirname(verdictPath);
const taskDir = ${JSON.stringify(dirname(workItem))};
const taskFile = ${JSON.stringify(workItem)};
const worktree = process.env.FIXTURE_WORKTREE;
const addDirs = args.flatMap((value, index) => value === '--add-dir' ? [args[index + 1]] : []);
const sourceDir = prompt.match(/worktree at \x60([^\x60]+)\x60/)[1];

// A native Codex invocation treats every --add-dir as writable. If the real
// worktree is ever granted that way, fail before touching it.
if (addDirs.includes(worktree)) {
  writeFileSync(join(worktree, 'native-worktree-write.txt'), 'must be denied');
  process.exit(3);
}
if (!addDirs.includes(sourceDir) || sourceDir === worktree) process.exit(4);
writeFileSync(verdictPath, JSON.stringify({ verdict: 'APPROVED', blocking: [] }));
writeFileSync(join(runDir, 'review-round-1.md'), 'review complete\\n');
writeFileSync(join(runDir, 'README.md'), 'artifact cwd\\n');
writeFileSync(join(runDir, 'custom-cwd.txt'), process.cwd());
writeFileSync(join(runDir, 'source-read.md'), readFileSync(join(sourceDir, 'README.md')));
if (addDirs.includes(taskDir)) appendFileSync(taskFile, '\\n## Code Review\\n\\nReview complete.\\n');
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

  assert.equal(summary.stalled, null);
  assert.equal(await readFile(join(root, 'README.md'), 'utf8'), '# fixture\n');
  assert.equal(await readFile(join(summary.runDir, 'README.md'), 'utf8'), 'artifact cwd\n');
  const reviewCwd = (await readFile(join(summary.runDir, 'custom-cwd.txt'), 'utf8')).trim();
  assert.notEqual(reviewCwd, summary.runDir);
  assert.match(reviewCwd, /aloop-source-[^\\/]+[\\/]repo$/);
  assert.equal(await readFile(join(summary.runDir, 'review-round-1.md'), 'utf8'), 'review complete\n');
  const sourceRead = await readFile(join(summary.runDir, 'source-read.md'), 'utf8');
  assert.equal(sourceRead.replaceAll('\r\n', '\n'), '# fixture\n');
  assert.match(await readFile(workItem, 'utf8'), /## Code Review/);
});

test('a native Codex pr-description phase does not receive the external task-file repo as writable', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  engines: { default: 'codex' },
  phases: ['pr-description'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  await stubCommand(
    binDir,
    'codex',
    `import { writeFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const args = process.argv.slice(2);
if (args[0] === '--version') process.exit(0);
const prompt = process.argv.includes('--version') ? '' : readFileSync(0, 'utf8');
const prPath = prompt.slice(prompt.indexOf('Write ')).split(String.fromCharCode(96))[1];
const taskDir = ${JSON.stringify(dirname(workItem))};
const addDirs = args.flatMap((value, index) => value === '--add-dir' ? [args[index + 1]] : []);

// pr-description only writes RUN_DIR/pr.md; only the verdict (review) phase's
// prompt is instructed to edit the external task-file repo. Receiving it as
// writable here would be a privilege leak — fail before touching it.
if (addDirs.includes(taskDir)) {
  writeFileSync(taskDir + '/native-task-file-write.txt', 'must be denied');
  process.exit(3);
}
writeFileSync(join(dirname(prPath), 'custom-cwd.txt'), process.cwd());
writeFileSync(prPath, 'Title: fixture pr\\n\\nBody text.\\n');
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

  assert.equal(summary.stalled, null);
  assert.equal(await readFile(join(summary.runDir, 'pr.md'), 'utf8'), 'Title: fixture pr\n\nBody text.\n');
  const descriptionCwd = (await readFile(join(summary.runDir, 'custom-cwd.txt'), 'utf8')).trim();
  assert.notEqual(descriptionCwd, summary.runDir);
  assert.match(descriptionCwd, /aloop-source-[^\\/]+[\\/]repo$/);
  assert.equal(await readFile(join(dirname(workItem), 'native-task-file-write.txt'), 'utf8').catch(() => null), null);
});

test('an unaware custom read-only adapter starts in the source snapshot', async () => {
  const { root, workItem } = await repoFixture({
    config: `export default {
  adapters: {
    unaware: {
      command: ({ prompt }) => ({
        command: process.execPath,
        args: ['-e', ${JSON.stringify(`
          const { writeFileSync } = require('node:fs');
          const { join, dirname } = require('node:path');
          const prompt = process.argv[1];
          const verdictPath = prompt.slice(prompt.indexOf('write this JSON to')).split(String.fromCharCode(96))[1];
          writeFileSync(join(dirname(verdictPath), 'README.md'), 'custom artifact cwd\\n');
          writeFileSync(join(dirname(verdictPath), 'custom-cwd.txt'), process.cwd());
          writeFileSync(verdictPath, JSON.stringify({ verdict: 'APPROVED', blocking: [] }));
        `)}, prompt],
      }),
    },
  },
  engines: { default: 'unaware' },
  phases: ['review'],
  worktrees: false,
};
`,
  });

  const originalLog = console.log;
  console.log = () => {};
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    console.log = originalLog;
  }

  assert.equal(summary.stalled, null);
  assert.equal(await readFile(join(root, 'README.md'), 'utf8'), '# fixture\n');
  assert.equal(await readFile(join(summary.runDir, 'README.md'), 'utf8'), 'custom artifact cwd\n');
  const reviewCwd = (await readFile(join(summary.runDir, 'custom-cwd.txt'), 'utf8')).trim();
  assert.notEqual(reviewCwd, summary.runDir);
  assert.match(reviewCwd, /aloop-source-[^\\/]+[\\/]repo$/);
});

test('the claude renderer turns stream events into readable progress lines', () => {
  assert.equal(
    renderClaudeEvent({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'yarn  test' } }] },
    }),
    '  \u2192 Bash yarn test\n',
  );
  assert.equal(
    renderClaudeEvent({ type: 'system', subtype: 'permission_denied', tool_name: 'Bash' }),
    '  \u26a0 permission denied: Bash\n',
  );
  assert.equal(
    renderClaudeEvent({ type: 'assistant', message: { content: [{ type: 'text', text: 'all done' }] } }),
    'all done\n',
  );
  assert.equal(renderClaudeEvent({ type: 'system', subtype: 'thinking_tokens', estimated_tokens: 50 }), '');
});

test('the agy adapter auto-approves tools and streams so a long phase is not mistaken for a hang', () => {
  const args = adapterFor('agy').command({
    prompt: 'do it',
    cwd: '/w',
    addDirs: [],
    permissions: ['write-worktree'],
  }).args;
  // Headless agy cannot answer a permission prompt, so without this it denies the
  // first command tool and exits 0 having done nothing.
  assert.ok(args.includes('--dangerously-skip-permissions'), 'auto-approves tools in headless mode');
  // Default `text` output buffers every byte until exit — a working multi-minute
  // phase then looks identical to a hang.
  assert.ok(args.includes('--output-format') && args.includes('stream-json'), 'streams events');
  assert.equal(args.includes('text'), false, 'text output withholds every byte until exit');
});

test('the agy renderer turns stream events into readable progress lines', () => {
  assert.equal(
    renderAgyEvent({ event: 'init', conversation_id: '4358ea87-71e3-4662', init: { model: 'gemini-3.6-flash' } }),
    '  · session 4358ea87 model gemini-3.6-flash\n',
  );
  assert.equal(
    renderAgyEvent({
      event: 'step_update',
      step_update: {
        step_type: 'tool',
        state: 'ACTIVE',
        tool_name: 'run_command',
        tool_info: { parameters: { CommandLine: 'echo  hi' } },
      },
    }),
    '  → run_command echo hi\n',
  );
  assert.equal(
    renderAgyEvent({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'all done' } }),
    'all done',
  );
  assert.equal(
    renderAgyEvent({
      event: 'step_update',
      step_update: { step_type: 'tool', state: 'DONE', tool_info: { error: 'boom' } },
    }),
    '  ✗ boom\n',
  );
  assert.equal(
    renderAgyEvent({ event: 'result', result: { status: 'SUCCESS', num_turns: 1, duration_seconds: 1.96 } }),
    '  ✓ done 1 turn 2s\n',
  );
  assert.equal(
    renderAgyEvent({ event: 'result', result: { status: 'ERROR', error: 'invalid model', num_turns: 0 } }),
    '  ✗ error: invalid model\n',
  );
  // The enormous init tool list and user-input steps render as nothing.
  assert.equal(renderAgyEvent({ event: 'step_update', step_update: { step_type: 'user_input', state: 'DONE' } }), '');
});

test('the gemini adapter carries the prompt on stdin, not the command line', () => {
  const result = adapterFor('gemini').command({
    prompt: 'do it',
    cwd: '/w',
    addDirs: [],
    permissions: ['write-worktree'],
  });
  // Built-in adapters use stdin because Windows shims can corrupt a prompt that
  // rides through cmd.exe; stdin is a pipe cmd.exe never parses.
  assert.equal(result.input, 'do it', 'prompt travels on stdin');
  assert.equal(result.args.includes('do it'), false, 'prompt is never an argv element');
  // `-p ""` still selects headless mode; Gemini appends --prompt to stdin, so an
  // empty flag leaves the stdin prompt as the whole prompt.
  assert.equal(result.args[result.args.indexOf('--prompt') + 1], '', 'empty --prompt selects headless mode');
});

test('the gemini adapter trusts the workspace, auto-approves tools, and streams', () => {
  const args = adapterFor('gemini').command({
    prompt: 'do it',
    cwd: '/w',
    addDirs: [],
    permissions: ['write-worktree'],
  }).args;
  // Headless gemini cannot answer a permission prompt, so a worktree-writing
  // phase needs yolo to auto-approve the shell tools that build/test/commit.
  assert.equal(args[args.indexOf('--approval-mode') + 1], 'yolo', 'auto-approves tools in headless mode');
  // A fresh worktree is untrusted; without this gemini refuses to run and does nothing.
  assert.ok(args.includes('--skip-trust'), 'trusts the untrusted worktree for this run');
  // Default `text` output buffers every byte until exit — a working multi-minute
  // phase then looks identical to a hang.
  assert.ok(args.includes('--output-format') && args.includes('stream-json'), 'streams events');
  assert.equal(args.includes('text'), false, 'text output withholds every byte until exit');
});

test('the gemini adapter passes a configured model and never emits an effort flag', () => {
  const args = adapterFor('gemini').command({
    prompt: 'do it',
    cwd: '/w',
    addDirs: [],
    agent: { model: 'gemini-3-pro', effort: 'high' },
  }).args;
  assert.ok(args.includes('--model') && args.includes('gemini-3-pro'));
  // Gemini CLI has no effort flag; a configured effort is silently ignored.
  assert.equal(args.includes('--effort'), false);
  assert.equal(args.includes('high'), false);
});

test('the gemini renderer turns real stream events into readable progress lines', () => {
  // Event shapes below match the Gemini CLI headless emitter (init, message,
  // tool_use, tool_result, error, result); see renderGeminiEvent's doc comment.
  assert.equal(
    renderGeminiEvent({ type: 'init', session_id: 'ca1237fb-71fc-43e3', model: 'auto' }),
    '  · session ca1237fb model auto\n',
  );
  // Assistant text streams as deltas, passed through verbatim (no forced newline).
  assert.equal(renderGeminiEvent({ type: 'message', role: 'assistant', content: 'all done', delta: true }), 'all done');
  // The user turn is the prompt aloop already wrote; echoing it back is noise.
  assert.equal(renderGeminiEvent({ type: 'message', role: 'user', content: 'do it' }), '');
  // A tool call surfaces the tool and its most descriptive parameter.
  assert.equal(
    renderGeminiEvent({
      type: 'tool_use',
      tool_name: 'run_shell_command',
      tool_id: 'call-1',
      parameters: { command: 'npm  test' },
    }),
    '  → run_shell_command npm test\n',
  );
  // A failed tool result is surfaced; a successful one is not (its output is huge).
  assert.equal(
    renderGeminiEvent({
      type: 'tool_result',
      tool_id: 'call-1',
      status: 'error',
      error: { type: 'TOOL_EXECUTION_ERROR', message: 'boom' },
    }),
    '  ✗ boom\n',
  );
  assert.equal(renderGeminiEvent({ type: 'tool_result', tool_id: 'call-2', status: 'success', output: 'ok' }), '');
  // Non-fatal warnings and system errors stay visible so a stall is not silent.
  assert.equal(
    renderGeminiEvent({ type: 'error', severity: 'warning', message: 'Agent execution blocked' }),
    '  ⚠ Agent execution blocked\n',
  );
  assert.equal(
    renderGeminiEvent({ type: 'error', severity: 'error', message: 'quota exhausted' }),
    '  ✗ quota exhausted\n',
  );
  assert.equal(
    renderGeminiEvent({ type: 'result', status: 'success', stats: { tool_calls: 1, duration_ms: 1960 } }),
    '  ✓ done 1 tool call 2s\n',
  );
  assert.equal(
    renderGeminiEvent({ type: 'result', status: 'error', error: { message: 'invalid model' } }),
    '  ✗ error: invalid model\n',
  );
  // An unrecognized event renders as nothing rather than raw JSON.
  assert.equal(renderGeminiEvent({ type: 'thinking', content: 'hmm' }), '');
});

test('the jsonl renderer captures Gemini token counts reported under result stats', () => {
  const renderer = createJsonlRenderer(renderGeminiEvent);
  renderer.write(
    '{"type":"result","status":"success","stats":{"total_tokens":42,"input_tokens":30,"output_tokens":12}}\n',
  );
  assert.deepEqual(renderer.usage(), { tokens: 42 });
});

test('the jsonl renderer reassembles events split across chunks and passes plain text through', () => {
  const renderer = createJsonlRenderer((event) => `[${event.n}]`);
  const stream = '{"n":1}\nnot json\n{"n":2}\n{"n":3}';
  let out = '';
  for (let index = 0; index < stream.length; index += 5) out += renderer.write(stream.slice(index, index + 5));
  assert.equal(out, '[1]not json\n[2]');
  assert.equal(renderer.end(), '[3]', 'a trailing line with no newline is still rendered');
});

test('the jsonl renderer exposes normalized token and cost usage when reported', () => {
  const renderer = createJsonlRenderer(() => '');
  renderer.write('{"usage":{"input_tokens":12,"output_tokens":8,"cost":0.25}}\n');
  assert.deepEqual(renderer.usage(), { tokens: 20, cost: 0.25 });
});

test('the jsonl renderer captures Claude result total_cost_usd', () => {
  const renderer = createJsonlRenderer(renderClaudeEvent);
  renderer.write('{"type":"result","subtype":"success","total_cost_usd":0.37}\n');
  assert.deepEqual(renderer.usage(), { cost: 0.37 });
});

test('the jsonl renderer combines Claude result usage and total cost', () => {
  const renderer = createJsonlRenderer(renderClaudeEvent);
  renderer.write(
    '{"type":"result","subtype":"success","usage":{"input_tokens":12,"output_tokens":8},"total_cost_usd":0.37}\n',
  );
  assert.deepEqual(renderer.usage(), { tokens: 20, cost: 0.37 });
});

test('the default per-command timeout leaves room for a real implement phase', () => {
  assert.ok(defaults.timeoutMs >= 60 * 60 * 1000, 'an hour or more');
});

test('slugFor derives a filesystem-safe slug from bare names and paths with various extensions', () => {
  assert.equal(slugFor('/home/j/wiki/work-items/afmt-Clippy_Cleanup.md'), 'afmt-clippy-cleanup');
  assert.equal(slugFor(String.raw`C:\wiki\work-items\my-spec.md`), 'my-spec');
  assert.equal(slugFor('my-spec.txt'), 'my-spec');
  assert.equal(slugFor('/path/to/feature.markdown'), 'feature');
  assert.equal(slugFor('bare-name'), 'bare-name');
  assert.equal(slugFor(null), '');
});

test('buildTaskContext formats all four combinations of task and taskFile', () => {
  assert.equal(
    buildTaskContext({ task: 'Do X', taskFile: 'spec.md' }),
    'Your task:\n\nDo X\n\nFull details in `spec.md`.',
  );
  assert.equal(buildTaskContext({ task: 'Do X', taskFile: null }), 'Your task:\n\nDo X');
  assert.equal(buildTaskContext({ task: null, taskFile: 'spec.md' }), 'Your task is described in `spec.md`.');
  assert.equal(buildTaskContext({ task: null, taskFile: null }), '');
});

test('manifest hashes are deterministic and ignore function-valued config', async () => {
  const first = { z: 2, nested: { b: 'two', a: 'one' }, adapter: () => 'first' };
  const second = { adapter: () => 'second', nested: { a: 'one', b: 'two' }, z: 2 };
  assert.equal(hashConfig(first), hashConfig(second));
  assert.equal(hashText('same prompt'), hashText('same prompt'));
  assert.notEqual(hashText('same prompt'), hashText('changed prompt'));

  const renderVariables = (taskContext) => ({
    TASK_CONTEXT: taskContext,
    REPO: '/repo',
    BRANCH: 'feat/demo',
    BASE_BRANCH: 'master',
    RUN_DIR: '/run',
    GATE_COMMANDS: 'true',
  });
  const firstRender = await renderPrompt('implement', renderVariables('same task'), {
    projectPromptDir: '/missing-project-prompts',
  });
  const secondRender = await renderPrompt('implement', renderVariables('same task'), {
    projectPromptDir: '/missing-project-prompts',
  });
  const changedRender = await renderPrompt('implement', renderVariables('changed task'), {
    projectPromptDir: '/missing-project-prompts',
  });
  assert.equal(hashText(firstRender.prompt), hashText(secondRender.prompt));
  assert.notEqual(hashText(firstRender.prompt), hashText(changedRender.prompt));
});

test('run metrics aggregate phase usage and reviewer convergence', () => {
  const metrics = computeRunMetrics({
    phases: [
      { phase: 'implement', role: 'agent', status: 'completed', durationMs: 100, tokens: 10, cost: 0.1 },
      {
        phase: 'review',
        role: 'verdict',
        round: 1,
        status: 'completed',
        durationMs: 20,
        tokens: 5,
        cost: 0.05,
        verdict: { verdict: 'CHANGES_REQUESTED', blocking: [{ issue: 'fix' }] },
      },
      { phase: 'address', role: 'repair', round: 1, status: 'completed', durationMs: 30, tokens: 7, cost: 0.07 },
      {
        phase: 'review',
        role: 'verdict',
        round: 2,
        status: 'completed',
        durationMs: 25,
        tokens: 6,
        cost: 0.06,
        verdict: { verdict: 'APPROVED', blocking: [] },
      },
    ],
  });

  assert.deepEqual(metrics.total, {
    durationMs: 175,
    tokens: 28,
    cost: 0.28,
    usageCoverage: {
      applicableEntries: 4,
      tokensReported: 4,
      costReported: 4,
      tokenCoverage: 1,
      costCoverage: 1,
    },
  });
  assert.equal(metrics.phases.review.durationMs, 45);
  assert.equal(metrics.convergence.roundsToConverge, 2);
  assert.deepEqual(metrics.convergence.roundsToApprovalDistribution, { 2: 1 });
  assert.equal(metrics.reviewer.catchRate, 0.5);
  assert.equal(metrics.reviewer.findingsCleared, 1);
  assert.equal(metrics.reviewer.findingsClearedPerRound, 1);
});

test('review group metrics count only aggregate verdicts and real agent usage', () => {
  const verdict = (phase, round, result, blocking = []) => ({
    phase,
    round,
    reviewGroup: 'review',
    status: 'completed',
    durationMs: 10,
    tokens: 2,
    cost: 0.02,
    verdict: { verdict: result, blocking },
  });
  const blocked = [{ issue: 'fix security finding' }];
  const entries = [
    verdict('review', 1, 'APPROVED'),
    verdict('review-security', 1, 'CHANGES_REQUESTED', blocked),
    { ...verdict('review', 1, 'CHANGES_REQUESTED', blocked), aggregate: true, tokens: undefined, cost: undefined },
    verdict('review', 2, 'APPROVED'),
    verdict('review-security', 2, 'APPROVED'),
    { ...verdict('review', 2, 'APPROVED'), aggregate: true, tokens: undefined, cost: undefined },
  ];
  const metrics = computeRunMetrics({ phases: entries });
  assert.equal(metrics.reviewer.rounds, 2);
  assert.equal(metrics.reviewer.approvals, 1);
  assert.equal(metrics.reviewer.changesRequested, 1);
  assert.equal(metrics.reviewer.findingsCleared, 1);
  assert.equal(metrics.convergence.roundsToConverge, 2);
  assert.equal(metrics.convergence.roundsObserved, 2);
  assert.equal(metrics.phases.review.entries, 2);
  assert.equal(metrics.total.tokens, 8);
  assert.equal(metrics.total.cost, 0.08);
});

test('metrics preserve unknown usage while reporting duration', () => {
  const metrics = computeRunMetrics({
    phases: [{ phase: 'gate', role: 'gate', status: 'completed', durationMs: 42, gateReceipts: [] }],
  });
  assert.deepEqual(metrics.total, {
    durationMs: 42,
    tokens: null,
    cost: null,
    usageCoverage: {
      applicableEntries: 0,
      tokensReported: 0,
      costReported: 0,
      tokenCoverage: null,
      costCoverage: null,
    },
  });
  assert.equal(metrics.phases.gate.durationMs, 42);
  assert.equal(metrics.phases.gate.tokens, null);
  assert.equal(metrics.phases.gate.cost, null);
});

test('run metrics sum agent usage without gate entries erasing totals', () => {
  const metrics = computeRunMetrics({
    phases: [
      { phase: 'implement', kind: 'agent', role: 'agent', status: 'completed', durationMs: 80, tokens: 10, cost: 0.1 },
      { phase: 'gate', kind: 'gate', role: 'gate', status: 'completed', durationMs: 40, gateReceipts: [] },
    ],
  });

  assert.equal(metrics.total.durationMs, 120);
  assert.equal(metrics.total.tokens, 10);
  assert.equal(metrics.total.cost, 0.1);
  assert.deepEqual(metrics.total.usageCoverage, {
    applicableEntries: 1,
    tokensReported: 1,
    costReported: 1,
    tokenCoverage: 1,
    costCoverage: 1,
  });
});

test('run metrics sum review usage without judge entries erasing totals', () => {
  const judge = (details) => ({
    phase: 'review',
    role: 'judge',
    round: 2,
    status: 'completed',
    durationMs: 5,
    ...details,
  });
  const metrics = computeRunMetrics({
    phases: [
      { phase: 'review', role: 'verdict', round: 2, status: 'completed', durationMs: 50, tokens: 100, cost: 1 },
      judge({ decision: { skipped: 'no previous blocking findings' } }),
      judge({ status: 'stalled', failure: { reason: 'timeout' } }),
      judge({ status: 'skipped' }),
      judge({ judge: 'byo', decision: { repeated: false, matches: [] }, action: 'keep going' }),
      { phase: 'review', role: 'review-override', round: 2, status: 'completed', reason: 'repeated-blockers' },
    ],
  });

  assert.equal(metrics.total.tokens, 100);
  assert.equal(metrics.total.cost, 1);
  assert.equal(metrics.total.usageCoverage.applicableEntries, 1);
  assert.equal(metrics.phases.review.tokens, 100);
  assert.equal(metrics.phases.review.cost, 1);
  assert.equal(metrics.phases.review.attempts, 1);
  assert.equal(metrics.phases.review.entries, 1);
  assert.equal(metrics.phases.review.completed, 1);
  assert.equal(metrics.phases.review.stalled, 0);
  assert.equal(metrics.phases.review.skipped, 0);
  assert.equal(metrics.phases.review.stallRate, 0);
  assert.equal(metrics.phases.review.durationMs, 50);
  assert.equal(metrics.total.durationMs, 50);
  assert.equal(metrics.judge.decisions, 4);
  assert.equal(metrics.judge.failedClosedStalls, 1);
  assert.equal(metrics.judge.reviewOverrides, 1);
  const aggregate = computeAggregateMetrics([
    {
      phases: [
        { phase: 'review', status: 'completed', durationMs: 50, tokens: 100, cost: 1 },
        judge({ status: 'stalled', failure: { reason: 'timeout' } }),
      ],
    },
  ]);
  assert.equal(aggregate.phases.review.attempts, 1);
  assert.equal(aggregate.phases.review.stalled, 0);
  assert.equal(aggregate.total.durationMs, aggregate.phases.review.durationMs);
});

test('aggregate metrics combine runs and calculate distributions', () => {
  const first = {
    phases: [
      {
        phase: 'review',
        role: 'verdict',
        round: 1,
        status: 'completed',
        durationMs: 10,
        tokens: 2,
        cost: 0.02,
        verdict: { verdict: 'APPROVED', blocking: [] },
      },
    ],
  };
  const second = {
    phases: [
      {
        phase: 'review',
        role: 'verdict',
        round: 1,
        status: 'completed',
        durationMs: 20,
        verdict: { verdict: 'CHANGES_REQUESTED', blocking: [{ issue: 'fix' }] },
      },
    ],
  };
  const metrics = computeAggregateMetrics([first, second]);
  assert.equal(metrics.runs, 2);
  assert.equal(metrics.total.durationMs, 30);
  assert.equal(metrics.total.tokens, null);
  assert.deepEqual(metrics.total.usageCoverage, {
    applicableEntries: 2,
    tokensReported: 1,
    costReported: 1,
    tokenCoverage: 0.5,
    costCoverage: 0.5,
  });
  assert.deepEqual(metrics.convergence.roundsToApprovalDistribution, { 1: 1 });
  assert.equal(metrics.reviewer.rounds, 2);
  assert.equal(metrics.reviewer.catchRate, 0.5);
});

test('read operations surface per-run and aggregate metrics from saved manifests', async () => {
  const runs = await mkdtemp(join(tmpdir(), 'loop-runs-'));
  const runDir = join(runs, 'demo');
  await mkdir(runDir, { recursive: true });
  await writeFile(
    join(runDir, 'state.json'),
    JSON.stringify({
      runId: 'run-1',
      status: 'completed',
      completed: ['review'],
      branch: 'feat/demo',
      startedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:01:00.000Z',
    }),
  );
  await writeFile(
    join(runDir, 'manifest.json'),
    JSON.stringify({
      phases: [
        {
          phase: 'review',
          role: 'verdict',
          round: 1,
          status: 'completed',
          durationMs: 60,
          verdict: { verdict: 'APPROVED', blocking: [] },
        },
      ],
    }),
  );

  const status = await getRunStatus(runs, 'demo');
  assert.equal(status.status, 'completed');
  assert.equal(status.metrics.total.durationMs, 60);
  assert.equal((await listRunStatuses(runs, { includeMetrics: true }))[0].metrics.reviewer.approvals, 1);
  assert.equal((await getAggregateMetrics(runs)).convergence.converged, 1);
});

test('loadRunsDir resolves the runs directory without validating the pipeline', async () => {
  const { root } = await repoFixture({
    // A gate phase with no gate commands makes loadConfig reject; loadRunsDir
    // must still resolve the configured runs directory.
    config: 'export default { gate: [], runsDir: "custom/runs" };\n',
  });
  await assert.rejects(loadConfig(root), /gate phase but no gate commands/);
  assert.equal(await loadRunsDir(root), 'custom/runs');
});

test('read-only commands inspect saved runs when the pipeline config is invalid', async () => {
  const { root } = await repoFixture({
    // No gate commands: the current pipeline is unrunnable, but saved runs must
    // remain inspectable for postmortem after a config change.
    config: 'export default { gate: [] };\n',
  });
  await assert.rejects(loadConfig(root), /gate phase but no gate commands/);

  const runDir = join(root, '.loop', 'runs', 'demo');
  await mkdir(runDir, { recursive: true });
  await writeFile(
    join(runDir, 'state.json'),
    JSON.stringify({
      runId: 'run-1',
      status: 'completed',
      completed: ['review'],
      branch: 'feat/demo',
    }),
  );
  await writeFile(
    join(runDir, 'manifest.json'),
    JSON.stringify({
      phases: [
        {
          phase: 'review',
          role: 'verdict',
          round: 1,
          status: 'completed',
          durationMs: 60,
          verdict: { verdict: 'APPROVED', blocking: [] },
        },
      ],
    }),
  );

  const { runsDir } = await resolveRunsDir(root);
  const metrics = await getAggregateMetrics(runsDir);
  const status = await getRunStatus(runsDir, 'demo');

  assert.equal(metrics.runs, 1);
  assert.equal(metrics.total.durationMs, 60);
  assert.equal(status.status, 'completed');
  assert.equal(status.metrics.total.durationMs, 60);
});

test('RunState persists phase completion across reopen', async () => {
  const runs = await mkdtemp(join(tmpdir(), 'loop-runs-'));
  const state = await openFixtureState(runs, 'demo', { branch: 'feat/demo' });
  await state.markComplete('implement');
  const reopened = await openFixtureState(runs, 'demo', {});
  assert.equal(reopened.isComplete('implement'), true);
  assert.equal(reopened.isComplete('review'), false);
  assert.equal(reopened.data.branch, 'feat/demo');
});

test('RunState persists the append-only manifest beside state', async () => {
  const runs = await mkdtemp(join(tmpdir(), 'loop-runs-'));
  const state = await openFixtureState(runs, 'demo', {});
  state.manifest.append({ phase: 'gate', status: 'completed' });
  await state.save();

  const saved = JSON.parse(await readFile(join(state.dir, 'manifest.json'), 'utf8'));
  assert.equal(saved.manifestVersion, 1);
  assert.equal(saved.phases[0].phase, 'gate');
  const reopened = await openFixtureState(runs, 'demo', {});
  assert.equal(reopened.manifest.entries.length, 1);
  assert.equal(reopened.manifest.entries[0].status, 'completed');
});

test('RunState persists the reviewed commit for each verdict round', async () => {
  const runs = await mkdtemp(join(tmpdir(), 'loop-runs-'));
  const state = await openFixtureState(runs, 'demo', {});
  await state.record({
    rounds: { review: 2 },
    reviewedShas: { review: { 1: 'abc123', 2: 'def456' } },
  });
  const reopened = await openFixtureState(runs, 'demo', {});
  assert.deepEqual(reopened.data.reviewedShas.review, { 1: 'abc123', 2: 'def456' });
});

test('a read-only RunState stays in memory and ignores persisted state', async () => {
  const runs = await mkdtemp(join(tmpdir(), 'loop-runs-'));
  const persisted = await openFixtureState(runs, 'demo', { branch: 'feat/saved' });
  await persisted.record({ task: 'saved task' });

  const preview = await openFixtureState(runs, 'demo', { branch: 'feat/planned' }, { readOnly: true });
  assert.equal(preview.data.branch, 'feat/planned');
  assert.equal(preview.data.task, undefined);
  await preview.enterPhase('implement');
  assert.equal(preview.data.currentPhase, undefined);
  assert.equal(JSON.parse(await readFile(persisted.path, 'utf8')).currentPhase, undefined);

  await openFixtureState(runs, 'uncreated', {}, { readOnly: true });
  await assert.rejects(readdir(join(runs, 'uncreated')), { code: 'ENOENT' });
});

test('RunState keeps the last good state and manifest when a temp write is abandoned', async () => {
  const runs = await mkdtemp(join(tmpdir(), 'loop-runs-'));
  const state = await RunState.open(runs, 'demo', {});
  await state.record({ task: 'saved' });
  await state.saveManifest({ task: 'saved' });
  const stateBefore = await readFile(state.path, 'utf8');
  const manifestBefore = await readFile(state.manifestPath, 'utf8');
  await writeFile(`${state.path}.tmp`, '{ incomplete state');
  await writeFile(`${state.manifestPath}.tmp`, '{ incomplete manifest');
  await state.release();

  const reopened = await RunState.open(runs, 'demo', {}, { resume: true });
  assert.equal(reopened.data.task, 'saved');
  assert.equal(await readFile(reopened.path, 'utf8'), stateBefore);
  assert.equal(await readFile(reopened.manifestPath, 'utf8'), manifestBefore);
  assert.equal(reopened.data.schemaVersion, 1);
  assert.match(reopened.data.runId, /^[a-z0-9]+-[0-9a-f]{8}$/);
  await reopened.release();
});

test('RunState rejects a second active open and releases the lock', async () => {
  const runs = await mkdtemp(join(tmpdir(), 'loop-runs-'));
  const state = await RunState.open(runs, 'demo', {});
  assert.ok(state.lockToken?.processIdentity);
  if (process.platform === 'win32') assert.equal(state.lockToken.processIdentity, `win32:${process.pid}`);
  await assert.rejects(RunState.open(runs, 'demo', {}), /Run already active/);
  await state.release();

  const reopened = await RunState.open(runs, 'demo', {}, { resume: true });
  await reopened.release();
});

test('RunState recovers from an interrupted initial lock publication', async () => {
  const runs = await mkdtemp(join(tmpdir(), 'loop-runs-'));
  const runDir = join(runs, 'demo');
  await mkdir(join(runDir, 'lock'), { recursive: true });

  const state = await RunState.open(runs, 'demo', {}, { resume: true });
  assert.ok(state.lockToken, 'the empty lock was replaced with a published owner');
  await state.release();
});

test('RunState serializes concurrent stale-lock takeover', async () => {
  const runs = await mkdtemp(join(tmpdir(), 'loop-runs-'));
  const runDir = join(runs, 'demo');
  const lockDir = join(runDir, 'lock');
  await mkdir(runDir);
  await mkdir(lockDir);
  await writeFile(join(lockDir, 'owner-2147483647-deadbeef'), JSON.stringify({ pid: 2147483647, token: 'deadbeef' }));

  const results = await Promise.allSettled([
    RunState.acquireLock(runDir, 'first'),
    RunState.acquireLock(runDir, 'second'),
  ]);

  const acquired = results.filter(({ status }) => status === 'fulfilled');
  const rejected = results.filter(({ status }) => status === 'rejected');
  assert.equal(acquired.length, 1, 'exactly one contender may take over the stale lock');
  assert.equal(rejected.length, 1, 'the other contender must observe the new active lock');
  assert.match(/** @type {any} */ (rejected[0]).reason.message, /Run already active/);
  await RunState.releaseLock(runDir, /** @type {any} */ (acquired[0]).value);
});

test('RunState refuses unsupported and non-integer state and manifest schema versions', async () => {
  const runs = await mkdtemp(join(tmpdir(), 'loop-runs-'));
  const state = await RunState.open(runs, 'demo', {});
  await state.record({ task: 'saved' });
  await state.release();
  const saved = JSON.parse(await readFile(join(runs, 'demo', 'state.json'), 'utf8'));
  await writeFile(join(runs, 'demo', 'state.json'), JSON.stringify({ ...saved, schemaVersion: 999 }));
  await assert.rejects(RunState.open(runs, 'demo', {}, { resume: true }), /Unsupported state schemaVersion 999/);
  await writeFile(join(runs, 'demo', 'state.json'), JSON.stringify({ ...saved, schemaVersion: 'corrupt' }));
  await assert.rejects(
    RunState.open(runs, 'demo', {}, { resume: true }),
    /Unsupported state schemaVersion corrupt; expected an integer version/,
  );

  const valid = await RunState.open(runs, 'other', {});
  await valid.release();
  await writeFile(join(runs, 'other', 'manifest.json'), JSON.stringify({ schemaVersion: 999, task: 'bad' }));
  await assert.rejects(RunState.open(runs, 'other', {}, { resume: true }), /Unsupported manifest schemaVersion 999/);
});

test('RunState refuses to reuse an existing slug without --resume', async () => {
  const runs = await mkdtemp(join(tmpdir(), 'loop-runs-'));
  const state = await RunState.open(runs, 'demo', {});
  await state.markComplete('gate');
  await state.release();

  await assert.rejects(RunState.open(runs, 'demo', {}), /already contains a run.*--resume.*new --name/);
});

test('parseLoopArgs validates task options and numeric bounds', () => {
  const args = parseLoopArgs([
    '--task-file',
    'wi.md',
    '--task',
    'do it',
    '--name',
    'my-name',
    '--phases',
    'implement, gate',
    '--max-rounds',
    '2',
    '--base-branch',
    'other-branch',
    '-y',
  ]);
  assert.equal(args.taskFile, 'wi.md');
  assert.equal(args.task, 'do it');
  assert.equal(args.name, 'my-name');
  assert.deepEqual(args.phases, ['implement', 'gate']);
  assert.equal(args.maxRounds, 2);
  assert.equal(args.baseBranch, 'other-branch');
  assert.equal(args.yes, true);
  assert.equal(parseLoopArgs(['--preset', 'work-item']).preset, 'work-item');
  assert.deepEqual(parseLoopArgs(['status', 'demo', '--json']), {
    command: 'status',
    runName: 'demo',
    name: undefined,
    json: true,
    metrics: undefined,
    olderThanDays: undefined,
    task: undefined,
    taskFile: undefined,
    branch: undefined,
    baseBranch: undefined,
    engine: undefined,
    model: undefined,
    effort: undefined,
    overrideEngine: undefined,
    config: undefined,
    phases: undefined,
    maxRounds: undefined,
    noJudge: undefined,
    noEvidence: undefined,
    onRepeat: undefined,
    from: undefined,
    resume: undefined,
    note: undefined,
    noteFile: undefined,
    yes: undefined,
    noWorktree: undefined,
    noTui: undefined,
    quiet: undefined,
    noQuiet: undefined,
    heartbeatMinutes: undefined,
    dryRun: undefined,
    preset: undefined,
    force: undefined,
    branches: undefined,
    runNames: undefined,
    repo: undefined,
    intervalMs: undefined,
    once: undefined,
    timeoutMs: undefined,
    only: undefined,
    format: undefined,
    initial: undefined,
  });
  assert.deepEqual(parseLoopArgs(['init', '--preset', 'work-item', '--force']), {
    command: 'init',
    runName: undefined,
    task: undefined,
    taskFile: undefined,
    name: undefined,
    branch: undefined,
    baseBranch: undefined,
    engine: undefined,
    model: undefined,
    effort: undefined,
    overrideEngine: undefined,
    config: undefined,
    phases: undefined,
    maxRounds: undefined,
    noJudge: undefined,
    noEvidence: undefined,
    onRepeat: undefined,
    from: undefined,
    resume: undefined,
    note: undefined,
    noteFile: undefined,
    yes: undefined,
    noWorktree: undefined,
    noTui: undefined,
    quiet: undefined,
    noQuiet: undefined,
    heartbeatMinutes: undefined,
    dryRun: undefined,
    json: undefined,
    metrics: undefined,
    olderThanDays: undefined,
    preset: 'work-item',
    force: true,
    branches: undefined,
    runNames: undefined,
    repo: undefined,
    intervalMs: undefined,
    once: undefined,
    timeoutMs: undefined,
    only: undefined,
    format: undefined,
    initial: undefined,
  });
  assert.equal(parseLoopArgs(['-f', 'wi.md', '--config', 'configs/fast.mjs']).config, 'configs/fast.mjs');
  assert.equal(parseLoopArgs(['-f', 'wi.md', '--resume', '--engine', 'agy', '--override-engine']).overrideEngine, true);
  assert.equal(parseLoopArgs(['-f', 'wi.md', '--note', 'finish']).note, 'finish');
  assert.equal(parseLoopArgs(['-f', 'wi.md', '--note-file', 'note.md']).noteFile, 'note.md');
  assert.throws(() => parseLoopArgs(['-f', 'wi.md', '--max-rounds', 'zero']), /positive integer/);
});

test('init scaffolds an importable config and complete editable default prompts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'loop-init-'));
  const result = await initScaffold({ cwd: root });
  const promptNames = (await readdir(packagePrompts)).filter((name) => name.endsWith('.md')).sort();

  assert.equal(result.preset, null);
  assert.deepEqual((await readdir(join(root, '.loop', 'prompts'))).sort(), promptNames);
  const configPath = join(root, 'loop.config.mjs');
  const config = await readFile(configPath, 'utf8');
  assert.match(config, /REVIEW THESE before your first run/);
  assert.match(config, /Any agent phase can override default/);
  assert.match(config, /default \+ per-phase/);
  assert.match(config, /Prompts live in \.loop\/prompts/);
  assert.match(config, /happy agentic looping/);
  const loaded = await import(`${pathToFileURL(configPath).href}?t=${Date.now()}`);
  assert.equal(loaded.default.baseBranch, 'master');
  assert.deepEqual(loaded.default.gate, []);
});

test('init uses bundled preset config and overlays its prompts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'loop-init-preset-'));
  const result = await initScaffold({ cwd: root, preset: 'work-item' });
  const presetPrompt = await readFile(
    join(dirname(packagePrompts), 'presets', 'work-item', 'prompts', 'implement.md'),
    'utf8',
  );
  const copiedPrompt = await readFile(join(root, '.loop', 'prompts', 'implement.md'), 'utf8');
  const config = await readFile(join(root, 'loop.config.mjs'), 'utf8');

  assert.equal(result.preset, 'work-item');
  assert.equal(copiedPrompt, presetPrompt);
  assert.match(config, /gate: \['npm test'\]/);
  assert.match(config, /happy agentic looping/);
});

test('init refuses partial clobbers, supports force, and leaves extra prompts intact', async () => {
  const root = await mkdtemp(join(tmpdir(), 'loop-init-clobber-'));
  await writeFile(join(root, 'loop.config.mjs'), 'export default {};\n');

  await assert.rejects(initScaffold({ cwd: root }), /Refusing to overwrite existing files:.*loop\.config\.mjs/s);
  await assert.rejects(readdir(join(root, '.loop', 'prompts')), { code: 'ENOENT' });

  await initScaffold({ cwd: root, force: true });
  await writeFile(join(root, '.loop', 'prompts', 'custom.md'), 'keep me\n');
  await initScaffold({ cwd: root, force: true });
  assert.equal(await readFile(join(root, '.loop', 'prompts', 'custom.md'), 'utf8'), 'keep me\n');
  await assert.rejects(
    initScaffold({ cwd: root, preset: 'unknown' }),
    /Unknown preset "unknown"\. Available: maintenance-bot, work-item/,
  );
});

test('init command dispatch returns JSON scaffold results', async () => {
  const root = await mkdtemp(join(tmpdir(), 'loop-init-command-'));
  const output = [];
  const result = /** @type {any} */ (
    await runCliOperationalCommand(
      parseLoopArgs(['init', '--json']),
      /** @type {any} */ ({ cwd: root, output: { log: (line) => output.push(line) } }),
    )
  );

  assert.equal(result.preset, null);
  assert.deepEqual(JSON.parse(output[0]), result);
});

test('a run-time preset renders bundled prompts and logs its selection', async () => {
  const { root, workItem } = await repoFixture({ phases: ['implement'] });
  const original = console.log;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  try {
    await runLoop({ args: { taskFile: workItem, cwd: root, preset: 'work-item', dryRun: true, yes: true } });
  } finally {
    console.log = original;
  }

  const output = lines.join('\n');
  assert.match(output, /preset\s+: work-item .*presets[\\/]work-item[\\/]prompts/);
  assert.match(output, /IN PROGRESS/);

  const genericLines = [];
  console.log = (message) => genericLines.push(String(message));
  try {
    await runLoop({ args: { taskFile: workItem, cwd: root, phases: ['implement'], dryRun: true, yes: true } });
  } finally {
    console.log = original;
  }
  assert.doesNotMatch(genericLines.join('\n'), /IN PROGRESS/);
});

test('a saved preset is reused on resume and rejects a conflicting flag', async () => {
  const { root, workItem } = await repoFixture({
    config:
      "export default { phases: ['gate'], gate: [{ argv: ['node', '-e', 'process.exit(0)'] }], worktrees: false, preset: 'work-item' };\n",
  });
  await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });

  const statePath = join(root, '.loop', 'runs', 'ss-demo-feature', 'state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  assert.equal(state.preset, 'work-item');

  const original = console.log;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  try {
    await runLoop({ args: { taskFile: workItem, cwd: root, resume: true, yes: true } });
  } finally {
    console.log = original;
  }
  assert.match(lines.join('\n'), /preset\s+: work-item/);
  await assert.rejects(
    runLoop({ args: { taskFile: workItem, cwd: root, resume: true, preset: 'other', yes: true } }),
    /Saved run used preset "work-item"; cannot resume with --preset "other"\. Start a new run instead\./,
  );
});

test('a relative external preset stays anchored to its original cwd on resume', async () => {
  const { root, workItem } = await repoFixture({
    config:
      "export default { phases: ['gate'], gate: [{ argv: ['node', '-e', 'process.exit(0)'] }], worktrees: false };\n",
  });
  const initialPreset = join(root, 'preset', 'prompts');
  const alternatePreset = join(root, 'resume', 'preset', 'prompts');
  await mkdir(initialPreset, { recursive: true });
  await mkdir(alternatePreset, { recursive: true });

  await runLoop({ args: { taskFile: workItem, cwd: root, preset: './preset', yes: true } });

  const statePath = join(root, '.loop', 'runs', 'ss-demo-feature', 'state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  assert.equal(state.preset, './preset');
  assert.equal(state.presetCwd, root);

  const original = console.log;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  try {
    await runLoop({
      args: { taskFile: workItem, cwd: join(root, 'resume'), resume: true, preset: './preset', yes: true },
    });
  } finally {
    console.log = original;
  }

  assert.ok(lines.includes(`preset    : ./preset (${initialPreset})`));
  assert.ok(!lines.includes(`preset    : ./preset (${alternatePreset})`));
});
