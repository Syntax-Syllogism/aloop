import './fast-process-identity.mjs';
import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  interpolate,
  loadTemplate,
  packagePresets,
  packagePrompts,
  renderPrompt,
  resolvePresetPromptDir,
} from '../src/prompts.mjs';
import { runLoop, buildTaskContext } from '../src/pipeline.mjs';
import { repoFixture } from './loop-fixtures.mjs';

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

test('review prompts tell the reviewer how to write the verdict file safely', async () => {
  for (const file of ['prompts/review.md', 'presets/work-item/prompts/review.md']) {
    const text = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.match(text, /single\s+quoted heredoc/, file);
    assert.match(text, /python -c/, file);
  }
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
