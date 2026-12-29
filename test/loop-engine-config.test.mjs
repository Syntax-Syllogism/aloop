import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaults, loadConfig } from '../src/config.mjs';
import { adapterFor, agentForPhase, resolvePhaseAgent } from '../src/adapters.mjs';
import { runLoop } from '../src/pipeline.mjs';
import { repoFixture } from './loop-fixtures.mjs';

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

test('the default per-command timeout leaves room for a real implement phase', () => {
  assert.ok(defaults.timeoutMs >= 60 * 60 * 1000, 'an hour or more');
});
