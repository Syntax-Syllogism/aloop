import './fast-process-identity.mjs';
import { stubCommand } from './stub-command.mjs';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.mjs';
import { computeRunMetrics } from '../src/metrics.mjs';
import { GitFacade } from '../src/git.mjs';
import { publish } from '../src/publish.mjs';
import { runLoop } from '../src/pipeline.mjs';
import {
  hermeticEnvironment,
  hermeticInvocation,
  normalizeHermeticConfig,
  resolvePhaseHermetic,
} from '../src/hermetic.mjs';
import { APPROVED } from '../src/verdict.mjs';
import { git, repoFixture, openFixtureState, captureTerminal } from './loop-fixtures.mjs';

const exec = promisify(execFile);

async function detectHermeticIntegrationRuntime() {
  const image = process.env.ALOOP_HERMETIC_IMAGE;
  if (!image) return null;
  const configuredRuntime = process.env.ALOOP_HERMETIC_RUNTIME;
  const runtimes = configuredRuntime ? [configuredRuntime] : ['docker', 'podman'];
  for (const runtime of runtimes) {
    try {
      await exec(runtime, ['info'], { timeout: 5_000 });
      await exec(runtime, ['image', 'inspect', image], { timeout: 5_000 });
      await exec(
        runtime,
        ['run', '--rm', image, 'sh', '-c', 'command -v git >/dev/null && command -v wget >/dev/null'],
        { timeout: 10_000 },
      );
      return { runtime, image };
    } catch {
      // Try the next installed runtime; capability-gated tests must stay green
      // on machines without a daemon or a suitable test image.
    }
  }
  return null;
}

test('--model and --effort override the default engine model and effort', async () => {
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
    await runLoop({ args: { taskFile: workItem, cwd: root, model: 'opus', effort: 'low', dryRun: true, yes: true } });
  } finally {
    console.log = original;
  }
  assert.match(lines.join('\n'), /engine: claude\s+model: opus\s+effort: low/);
});

test('--engine and --model together select a new engine and its model', async () => {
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
    await runLoop({
      args: { taskFile: workItem, cwd: root, engine: 'gemini', model: 'gemini-3-pro', dryRun: true, yes: true },
    });
  } finally {
    console.log = original;
  }
  assert.match(lines.join('\n'), /engine: gemini\s+model: gemini-3-pro/);
});

test('switching engines drops model and effort from name-less phase entries that move engines', async () => {
  const { root, workItem } = await repoFixture({
    config: `export default {
  engines: {
    default: { name: 'claude', model: 'sonnet', effort: 'high' },
    docs: { model: 'haiku', effort: 'low' },
    review: { name: 'claude', model: 'opus' },
    'review-security': { effort: 'max' },
  },
  reviewRoles: ['security'],
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['implement', 'docs', 'gate', 'review'],
  worktrees: false,
};
`,
  });
  const original = console.log;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  try {
    await runLoop({
      args: { taskFile: workItem, cwd: root, engine: 'codex', model: 'gpt-x', dryRun: true, yes: true },
    });
  } finally {
    console.log = original;
  }
  const output = lines.join('\n');
  // docs inherited claude; its claude model and effort must not reach codex.
  assert.match(output, /engines\.docs: dropped model=haiku effort=low \(configured for claude; this run uses codex\)/);
  assert.match(output, /\s+docs\s+codex model=gpt-x\n/);
  // review names its own engine, so it and its specialized reviewer keep their
  // settings (review no longer inherits effort from the codex default).
  assert.match(output, /\s+review\s+claude model=opus\n/);
  assert.match(output, /\s+review-security\s+claude model=opus effort=max/);
  assert.doesNotMatch(output, /engines\.review(-security)?: dropped/);
});

test('switching engines keeps a specialized reviewer entry whose review engine is a string', async () => {
  const { root, workItem } = await repoFixture({
    config: `export default {
  engines: { default: { name: 'claude' }, review: 'claude', 'review-security': { model: 'opus' } },
  reviewRoles: ['security'],
  phases: ['implement', 'review'],
  worktrees: false,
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
  assert.match(lines.join('\n'), /\s+review-security\s+claude model=opus/);
  assert.doesNotMatch(lines.join('\n'), /dropped/);
});

test('switching engines keeps phase entries when the engine is unchanged', async () => {
  const { root, workItem } = await repoFixture({
    config: `export default {
  engines: { default: { name: 'claude', model: 'sonnet' }, docs: { model: 'haiku' } },
  phases: ['implement', 'docs'],
  worktrees: false,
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
  assert.match(lines.join('\n'), /\s+docs\s+claude model=haiku/);
  assert.doesNotMatch(lines.join('\n'), /dropped/);
});

test('a dry-run resume uses configured agent settings instead of persisted settings', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  engines: { default: { name: 'claude', model: 'new-model', effort: 'high' } },
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['implement'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  await state.record({
    agentSettings: { implement: { name: 'agy', model: 'saved-model', effort: 'low' } },
  });
  const original = console.log;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  try {
    await runLoop({ args: { taskFile: workItem, cwd: root, resume: true, dryRun: true, yes: true } });
  } finally {
    console.log = original;
  }
  assert.match(lines.join('\n'), /engine: claude\s+model: new-model\s+effort: high/);
});

test('a supplied config file replaces the repository config', async () => {
  const { root } = await repoFixture({
    config: "export default { gate: [{ argv: ['node', '-e', 'process.exit(1)'] }] };\n",
  });
  const suppliedConfig = join(await mkdtemp(join(tmpdir(), 'loop-config-')), 'loop.config.mjs');
  await writeFile(
    suppliedConfig,
    "export default { gate: [{ argv: ['node', '-e', 'process.exit(0)'] }], phases: ['gate'], maxRounds: 7 };\n",
  );

  const config = await loadConfig(root, {}, suppliedConfig);

  assert.deepEqual(config.gate, [{ argv: ['node', '-e', 'process.exit(0)'] }]);
  assert.deepEqual(config.phases, ['gate']);
  assert.equal(config.maxRounds, 7);
});

test('a supplied config overrides saved agent settings and phase list on resume', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  engines: { default: { name: 'claude', model: 'repository-model', effort: 'high' } },
  gate: [{ argv: ['node', '-e', 'process.exit(1)'] }],
  phases: ['implement'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const suppliedConfig = join(await mkdtemp(join(tmpdir(), 'loop-config-')), 'resume.config.mjs');
  await writeFile(
    suppliedConfig,
    `export default {
  engines: { default: { name: 'codex', model: 'override-model', effort: 'medium' } },
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['gate', 'review'],
  maxRounds: 5,
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  );
  const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  await state.record({
    agentSettings: { implement: { name: 'agy', model: 'saved-model', effort: 'low' } },
  });

  const original = console.log;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  try {
    await runLoop({
      args: { taskFile: workItem, cwd: root, resume: true, config: suppliedConfig, dryRun: true, yes: true },
    });
  } finally {
    console.log = original;
  }

  const output = lines.join('\n');
  assert.match(output, /phases    : gate → review/);
  assert.match(output, /would run: node -e process\.exit\(0\)/);
  assert.match(output, /engine: codex\s+model: override-model\s+effort: medium/);
  assert.match(output, /review \(round 1\/5\)/);
});

test('a supplied resume config is snapshot in run state', async () => {
  const { root, workItem } = await repoFixture({ phases: ['implement'] });
  const suppliedConfig = join(await mkdtemp(join(tmpdir(), 'loop-config-')), 'resume.config.mjs');
  await writeFile(
    suppliedConfig,
    "export default { gate: [{ argv: ['node', '-e', 'process.exit(0)'] }], phases: ['gate'], maxRounds: 7, worktrees: false };\n",
  );
  const branch = 'feat/ss-demo-feature';
  await git(root, 'branch', branch);
  const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  await state.record({
    branch,
    worktree: root,
    agentSettings: { implement: { name: 'agy', model: 'saved-model', effort: 'low' } },
  });

  await runLoop({ args: { taskFile: workItem, cwd: root, resume: true, config: suppliedConfig, yes: true } });

  const resumedState = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  const override = resumedState.data.configOverrides.at(-1);
  assert.deepEqual(resumedState.data.agentSettings, {});
  assert.equal(override.path, suppliedConfig);
  assert.deepEqual(override.values.gate, [{ argv: ['node', '-e', 'process.exit(0)'] }]);
  assert.deepEqual(override.values.phases, ['gate']);
  assert.equal(override.values.maxRounds, 7);
});

test('a dry-run resume does not inspect a saved worktree', async () => {
  const { root, workItem } = await repoFixture({ phases: ['gate'] });
  const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  const missingWorktree = join(await mkdtemp(join(tmpdir(), 'loop-missing-worktree-')), 'removed');
  await state.record({ branch: 'feat/ss-demo-feature', worktree: missingWorktree, baseBranch: 'master' });

  const summary = await runLoop({ args: { taskFile: workItem, cwd: root, resume: true, dryRun: true, yes: true } });
  assert.notEqual(summary.worktree, missingWorktree);
  assert.equal(summary.worktree.endsWith('ss-demo-feature'), true);
});

test('a dry-run resume config does not consume a saved branch or worktree', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({ phases: ['gate'] });
  const savedWorktree = join(worktreeRoot, 'existing-run');
  await git(root, 'worktree', 'add', '-b', 'feat/saved-run', savedWorktree, 'master');
  const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  await state.record({ branch: 'feat/saved-run', worktree: savedWorktree, baseBranch: 'master' });
  const suppliedConfig = join(await mkdtemp(join(tmpdir(), 'loop-config-')), 'resume.config.mjs');
  await writeFile(
    suppliedConfig,
    "export default { branchPrefix: 'feat/other-', gate: [{ argv: ['node', '-e', 'process.exit(0)'] }], phases: ['gate'], worktrees: false };\n",
  );

  const summary = await runLoop({
    args: { taskFile: workItem, cwd: root, resume: true, config: suppliedConfig, dryRun: true, yes: true },
  });

  assert.equal(summary.branch, 'feat/other-ss-demo-feature');
  assert.equal(summary.worktree, root);
});

test('a supplied config must exist and cannot be combined with an engine-only resume override', async () => {
  const { root, workItem } = await repoFixture({ phases: ['implement'] });
  await assert.rejects(
    runLoop({ args: { taskFile: workItem, cwd: root, config: 'missing.config.mjs', dryRun: true, yes: true } }),
    /Loop config file does not exist/,
  );
  await assert.rejects(
    runLoop({
      args: {
        taskFile: workItem,
        cwd: root,
        resume: true,
        config: 'loop.config.mjs',
        engine: 'agy',
        overrideEngine: true,
        dryRun: true,
        yes: true,
      },
    }),
    /--config and --override-engine cannot be used together/,
  );
});

test('resume can override saved engines and records the change in state and phase logs', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  engines: { default: { name: 'claude', model: 'new-model', effort: 'xhigh' } },
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['implement'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  await state.record({
    agentSettings: { implement: { name: 'claude', model: 'saved-model', effort: 'low' } },
  });
  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  await stubCommand(binDir, 'agy', '');
  const originalPath = process.env.PATH;
  const originalExitCode = process.exitCode;
  const original = console.log;
  const lines = [];
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  console.log = (message) => lines.push(String(message));
  try {
    await runLoop({
      args: { taskFile: workItem, cwd: root, resume: true, engine: 'agy', overrideEngine: true, yes: true },
    });
  } finally {
    process.env.PATH = originalPath;
    process.exitCode = originalExitCode;
    console.log = original;
  }

  const resumedState = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  // Switching engines drops the saved model/effort — `saved-model` is a claude
  // model and means nothing to agy — so the override leaves only the new name.
  assert.deepEqual(resumedState.data.agentSettings.implement, { name: 'agy' });
  assert.deepEqual(resumedState.data.engineOverrides.at(-1).phases.implement, {
    from: { name: 'claude', model: 'saved-model', effort: 'low' },
    to: { name: 'agy' },
  });
  assert.match(lines.join('\n'), /resumed engine override:[\s\S]*implement: claude model=saved-model effort=low → agy/);
  const phaseLog = await readFile(join(root, '.loop/runs/ss-demo-feature/implement.log'), 'utf8');
  assert.match(phaseLog, /resumed override: claude model=saved-model effort=low → agy/);
});

test('a resume engine override applies --model and --effort to the new engine', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  engines: { default: { name: 'claude', model: 'new-model', effort: 'xhigh' } },
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['implement'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  await state.record({
    agentSettings: { implement: { name: 'claude', model: 'saved-model', effort: 'low' } },
  });
  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  await stubCommand(binDir, 'agy', '');
  const originalPath = process.env.PATH;
  const originalExitCode = process.exitCode;
  const original = console.log;
  const lines = [];
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  console.log = (message) => lines.push(String(message));
  try {
    await runLoop({
      args: {
        taskFile: workItem,
        cwd: root,
        resume: true,
        engine: 'agy',
        model: 'agy-pro',
        effort: 'high',
        overrideEngine: true,
        yes: true,
      },
    });
  } finally {
    process.env.PATH = originalPath;
    process.exitCode = originalExitCode;
    console.log = original;
  }

  const resumedState = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  // --model/--effort replace the dropped vendor-specific saved values on the new engine.
  assert.deepEqual(resumedState.data.agentSettings.implement, { name: 'agy', model: 'agy-pro', effort: 'high' });
  assert.deepEqual(resumedState.data.engineOverrides.at(-1).phases.implement, {
    from: { name: 'claude', model: 'saved-model', effort: 'low' },
    to: { name: 'agy', model: 'agy-pro', effort: 'high' },
  });
  assert.match(
    lines.join('\n'),
    /resumed engine override:[\s\S]*implement: claude model=saved-model effort=low → agy model=agy-pro effort=high/,
  );
});

test('a resume engine override rejects an effort the new engine cannot honor', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  engines: { default: { name: 'claude', model: 'new-model', effort: 'xhigh' } },
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['implement'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  await state.record({
    agentSettings: { implement: { name: 'claude', model: 'saved-model', effort: 'low' } },
  });
  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  await stubCommand(binDir, 'agy', '');
  const originalPath = process.env.PATH;
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  try {
    // agy supports low/medium/high, so xhigh must be rejected before any phase runs.
    await assert.rejects(
      runLoop({
        args: {
          taskFile: workItem,
          cwd: root,
          resume: true,
          engine: 'agy',
          effort: 'xhigh',
          overrideEngine: true,
          yes: true,
        },
      }),
      /does not support effort "xhigh"/,
    );
  } finally {
    process.env.PATH = originalPath;
  }
});

test('a dry-run engine override cannot consume persisted agent settings', async () => {
  const { root, workItem } = await repoFixture({
    config: `export default {
  adapters: { mytool: { command: ({ prompt }) => ({ command: 'mytool', args: [prompt] }) } },
  engines: { default: 'claude' },
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['implement'],
  worktrees: false,
};
`,
  });
  const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  await state.record({ agentSettings: { implement: { name: 'claude', effort: 'low' } } });

  const original = console.log;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  try {
    await assert.rejects(
      runLoop({
        args: {
          taskFile: workItem,
          cwd: root,
          resume: true,
          engine: 'mytool',
          overrideEngine: true,
          dryRun: true,
          yes: true,
        },
      }),
      /--override-engine requires saved agent settings from an earlier run/,
    );
  } finally {
    console.log = original;
  }
  assert.equal(lines.join('\n'), '');
});

test('resume engine override requires both resume and an engine', async () => {
  const { root, workItem } = await repoFixture({ phases: ['implement'] });
  await assert.rejects(
    runLoop({ args: { taskFile: workItem, cwd: root, engine: 'agy', overrideEngine: true, dryRun: true, yes: true } }),
    /--override-engine requires --resume/,
  );
  await assert.rejects(
    runLoop({ args: { taskFile: workItem, cwd: root, resume: true, overrideEngine: true, dryRun: true, yes: true } }),
    /--override-engine requires --engine/,
  );
});

test('a publishing phase stalls on a dirty worktree without invoking an agent', async () => {
  const { root, workItem, worktreeRoot } = await repoFixture({ phases: ['publish'] });
  const worktree = join(worktreeRoot, 'ss-demo-feature');
  await git(root, 'worktree', 'add', '-b', 'feat/ss-demo-feature', worktree, 'master');
  // An earlier phase leaving work uncommitted is exactly the state that used to
  // send the git agent into an uncommittable-repair spin until its timeout.
  await writeFile(join(worktree, 'DIRTY.txt'), 'uncommitted work\n');

  const original = console.log;
  const originalExitCode = process.exitCode;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, phases: ['publish'], yes: true } });
  } finally {
    console.log = original;
    process.exitCode = originalExitCode;
  }

  assert.equal(summary.stalled.phase, 'publish');
  assert.match(summary.stalled.reason, /uncommitted changes/);
  assert.match(summary.stalled.output, /DIRTY\.txt/);
  assert.deepEqual(summary.phases, [], 'the stalled phase is not recorded as complete');
  assert.doesNotMatch(lines.join('\n'), /engine:/, 'no agent runs over the dirty tree');
});

test('an unauthenticated GitHub CLI stalls publishing before it can push', async () => {
  const { root, workItem, worktreeRoot } = await repoFixture({ phases: ['publish'] });
  const worktree = join(worktreeRoot, 'ss-demo-feature');
  await git(root, 'worktree', 'add', '-b', 'feat/ss-demo-feature', worktree, 'master');
  const approvedSha = await git(worktree, 'rev-parse', 'HEAD');
  const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  await state.record({ branch: 'feat/ss-demo-feature', worktree, baseBranch: 'master' });
  state.manifest.append({
    phase: 'gate',
    kind: 'gate',
    role: 'gate',
    status: 'completed',
    outputSha: approvedSha,
  });
  state.manifest.append({
    phase: 'review',
    kind: 'agent',
    role: 'verdict',
    status: 'completed',
    verdict: { verdict: 'APPROVED', blocking: [], nits: [], sha: approvedSha },
  });
  await state.save();

  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  await stubCommand(binDir, 'gh', "console.error('not authenticated'); process.exit(1);");

  const originalPath = process.env.PATH;
  const originalExitCode = process.exitCode;
  const original = console.log;
  console.log = () => {};
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, resume: true, phases: ['publish'], yes: true } });
  } finally {
    process.env.PATH = originalPath;
    process.exitCode = originalExitCode;
    console.log = original;
  }

  assert.equal(summary.stalled.phase, 'publish');
  assert.match(summary.stalled.reason, /GitHub publishing precheck failed/);
  assert.deepEqual(summary.phases, []);
  const manifest = JSON.parse(await readFile(join(summary.runDir, 'manifest.json'), 'utf8'));
  const publishPhase = manifest.phases.find((phase) => phase.phase === 'publish');
  assert.equal(publishPhase.status, 'stalled');
});

test('publishing stalls when the approved SHA has no gate receipt before its review', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  // A partial run that begins at `review` never runs a gate: the review loop
  // starts with gateOk defaulted true and can approve HEAD. Publishing must
  // refuse a SHA no gate ever exercised.
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['review', 'publish'],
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
if (prompt.includes('Take on the role of a senior developer')) {
  writeFileSync(process.env.FIXTURE_VERDICT_PATH, JSON.stringify({ verdict: 'APPROVED', blocking: [], nits: [] }));
}
`,
  );

  const originalPath = process.env.PATH;
  const originalVerdictPath = process.env.FIXTURE_VERDICT_PATH;
  const originalExitCode = process.exitCode;
  const original = console.log;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  process.env.FIXTURE_VERDICT_PATH = join(root, '.loop/runs/ss-demo-feature/verdict-round-1.json');
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    process.env.PATH = originalPath;
    if (originalVerdictPath === undefined) delete process.env.FIXTURE_VERDICT_PATH;
    else process.env.FIXTURE_VERDICT_PATH = originalVerdictPath;
    process.exitCode = originalExitCode;
    console.log = original;
  }

  assert.equal(summary.stalled.phase, 'publish');
  assert.equal(
    summary.stalled.reason,
    `current HEAD matches approved review SHA ${await git(summary.worktree, 'rev-parse', 'HEAD')}, but no passing gate receipt for that SHA was recorded before the review`,
  );
  assert.doesNotMatch(summary.stalled.reason, /publishing requires the approved SHA/);
  assert.doesNotMatch(lines.join('\n'), /Push to/, 'the git agent never runs over an ungated approval');
  const manifest = JSON.parse(await readFile(join(summary.runDir, 'manifest.json'), 'utf8'));
  assert.equal(
    manifest.phases.some((entry) => entry.role === 'gate'),
    false,
    'no gate ran in this partial pipeline',
  );
  const publishPhase = manifest.phases.at(-1);
  assert.equal(publishPhase.phase, 'publish');
  assert.equal(publishPhase.status, 'stalled');
});

test('publishing stalls when HEAD advanced after an approved review', async () => {
  const { root, workItem, worktreeRoot } = await repoFixture({ phases: ['publish'] });
  const worktree = join(worktreeRoot, 'ss-demo-feature');
  await git(root, 'worktree', 'add', '-b', 'feat/ss-demo-feature', worktree, 'master');
  const approvedSha = await git(worktree, 'rev-parse', 'HEAD');
  const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  await state.record({ branch: 'feat/ss-demo-feature', worktree, baseBranch: 'master' });
  state.manifest.append({
    phase: 'review',
    kind: 'agent',
    role: 'verdict',
    status: 'completed',
    verdict: { verdict: 'APPROVED', blocking: [], nits: [], sha: approvedSha },
  });
  await state.save();

  await writeFile(join(worktree, 'post-approval.txt'), 'advanced\\n');
  await git(worktree, 'add', 'post-approval.txt');
  await git(worktree, 'commit', '-m', 'chore: advance after approval');

  const original = console.log;
  const originalExitCode = process.exitCode;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, resume: true, phases: ['publish'], yes: true } });
  } finally {
    console.log = original;
    process.exitCode = originalExitCode;
  }

  const currentSha = await git(worktree, 'rev-parse', 'HEAD');
  assert.equal(summary.stalled.phase, 'publish');
  assert.match(summary.stalled.reason, /does not match the approved review SHA/);
  assert.match(summary.stalled.output, new RegExp(approvedSha));
  assert.match(summary.stalled.output, new RegExp(currentSha));
  assert.doesNotMatch(lines.join('\\n'), /engine:/, 'no agent runs over an unattested tree');
  const manifest = JSON.parse(await readFile(join(summary.runDir, 'manifest.json'), 'utf8'));
  const entry = manifest.phases.at(-1);
  assert.equal(entry.phase, 'publish');
  assert.equal(entry.status, 'stalled');
  assert.equal(entry.approvedSha, approvedSha);
  assert.equal(entry.inputSha, currentSha);
});

test('a resume through the publish phase stalls without a completed current-SHA approval', async () => {
  const { root, workItem, worktreeRoot } = await repoFixture({ phases: ['publish'] });
  const worktree = join(worktreeRoot, 'ss-demo-feature');
  await git(root, 'worktree', 'add', '-b', 'feat/ss-demo-feature', worktree, 'master');
  // A capped review left owed findings, but the tree is clean. Publishing still
  // requires a completed approval for the current SHA.
  const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  await state.record({
    branch: 'feat/ss-demo-feature',
    worktree,
    baseBranch: 'master',
    rounds: { review: 3 },
    reviewedShas: { review: { 3: 'abc123' } },
    pendingRepairs: {
      review: {
        round: 3,
        reviewedSha: 'abc123',
        verdict: { verdict: 'CHANGES_REQUESTED', blocking: [{ file: 'src/x.mjs', line: 1, issue: 'later' }] },
        nextRepair: 0,
      },
    },
  });

  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  await stubCommand(binDir, 'claude', '');

  const originalPath = process.env.PATH;
  const originalExitCode = process.exitCode;
  const original = console.log;
  console.log = () => {};
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, resume: true, phases: ['publish'], yes: true } });
  } finally {
    process.env.PATH = originalPath;
    process.exitCode = originalExitCode;
    console.log = original;
  }

  assert.equal(summary.stalled.phase, 'publish');
  assert.match(summary.stalled.reason, /no completed approval from a review phase/);
  assert.match(summary.stalled.output, /approved SHA: \(none\)/);
  assert.deepEqual(summary.phases, []);
});

test('a dry-run resume does not use persisted nested repair settings', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  engines: { default: { name: 'claude', model: 'new-model', effort: 'high' } },
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['review', 'address'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  await state.record({
    agentSettings: {
      review: { name: 'agy', model: 'saved-review', effort: 'low' },
      address: { name: 'agy', model: 'saved-address', effort: 'low' },
    },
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
  assert.match(lines.join('\n'), /engine: claude\s+model: new-model\s+effort: high/);
  assert.doesNotMatch(lines.join('\n'), /saved-address/);
});

test('inline task only mode sets variables and adds no extra repo dir', async () => {
  const { root } = await repoFixture();
  const original = console.log;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  let summary;
  try {
    summary = await runLoop({
      args: { task: 'Add --json flag', name: 'json-flag', cwd: root, dryRun: true, yes: true },
    });
  } finally {
    console.log = original;
  }
  assert.equal(summary.branch, 'feat/json-flag');
  assert.equal(summary.task, 'json-flag');
  assert.equal(summary.taskFile, null);

  const output = lines.join('\n');
  assert.match(output, /task\s+: json-flag/);
  assert.doesNotMatch(output, /task file\s+:/);
  assert.match(output, /Your task:\n\nAdd --json flag/);
  assert.match(output, /Your task:\n\nAdd --json flag[\s\S]*Take on the role of a senior developer/);
  assert.doesNotMatch(output, /Your task is described in/);
});

test('task file only mode derives slug and handles external repo dir', async () => {
  const { root } = await repoFixture();
  const externalRepo = await repoFixture();
  const original = console.log;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  let summary;
  try {
    summary = await runLoop({
      args: { taskFile: externalRepo.workItem, cwd: root, dryRun: true, yes: true },
    });
  } finally {
    console.log = original;
  }
  assert.equal(summary.branch, 'feat/ss-demo-feature');
  assert.equal(summary.taskFile, externalRepo.workItem);

  const output = lines.join('\n');
  assert.ok(output.includes(`task file : ${externalRepo.workItem}`));
  assert.ok(output.includes(`Your task is described in \`${externalRepo.workItem}\``));
  assert.notEqual(externalRepo.root, root);

  const externalTaskRepo = await new GitFacade(dirname(externalRepo.workItem)).toplevel();
  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  const capturedArgsFile = join(binDir, 'captured-args.json');
  await stubCommand(
    binDir,
    'claude',
    `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(capturedArgsFile)}, JSON.stringify(process.argv));
process.stdout.write('adapter args captured\\n');
`,
  );

  const originalPath = process.env.PATH;
  const originalExitCode = process.exitCode;
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  try {
    await runLoop({
      args: { taskFile: externalRepo.workItem, cwd: root, phases: ['implement'], yes: true },
    });
  } finally {
    process.env.PATH = originalPath;
    process.exitCode = originalExitCode;
  }

  const capturedArgs = JSON.parse(await readFile(capturedArgsFile, 'utf8'));
  const addDirs = [];
  for (let i = 0; i < capturedArgs.length; i += 1) {
    if (capturedArgs[i] === '--add-dir' && capturedArgs[i + 1]) {
      addDirs.push(capturedArgs[i + 1]);
    }
  }

  assert.ok(
    addDirs.includes(externalTaskRepo),
    `expected adapter command args to include external repo dir ${externalTaskRepo}`,
  );
  assert.notEqual(externalTaskRepo, root);
});

test('same-repository task file grants its source directory to the adapter', async () => {
  const { root } = await repoFixture();
  const taskFile = join(root, 'tasks', 'same-repo.md');
  await mkdir(dirname(taskFile), { recursive: true });
  await writeFile(taskFile, '# Same-repository task\n');

  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  const capturedArgsFile = join(binDir, 'captured-args.json');
  await stubCommand(
    binDir,
    'claude',
    `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(capturedArgsFile)}, JSON.stringify(process.argv));
process.stdout.write('adapter args captured\\n');
`,
  );

  const originalPath = process.env.PATH;
  const originalExitCode = process.exitCode;
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  let summary;
  try {
    summary = await runLoop({
      args: { taskFile, cwd: root, phases: ['implement'], yes: true },
    });
  } finally {
    process.env.PATH = originalPath;
    process.exitCode = originalExitCode;
  }

  const capturedArgs = JSON.parse(await readFile(capturedArgsFile, 'utf8'));
  const addDirs = [];
  for (let i = 0; i < capturedArgs.length; i += 1) {
    if (capturedArgs[i] === '--add-dir' && capturedArgs[i + 1]) {
      addDirs.push(capturedArgs[i + 1]);
    }
  }

  assert.notEqual(summary.worktree, root, 'the adapter should run in a separate worktree');
  assert.equal(summary.taskFile, taskFile);
  assert.ok(
    addDirs.includes(dirname(taskFile)),
    `expected adapter command args to include task-file directory ${dirname(taskFile)}`,
  );
});

test('a writer adapter receives linked-worktree Git metadata', async () => {
  const capturedAddDirs = join(await mkdtemp(join(tmpdir(), 'loop-capture-')), 'add-dirs.json');
  const captureScript = `require('node:fs').writeFileSync(${JSON.stringify(capturedAddDirs)}, process.argv[1]);`;
  const { root, workItem } = await repoFixture({
    config: `export default {
  adapters: {
    capture: {
      command({ addDirs }) {
        return { command: process.execPath, args: ['-e', ${JSON.stringify(captureScript)}, JSON.stringify(addDirs)] };
      },
    },
  },
  engines: { default: 'capture' },
  phases: [{ name: 'capture', kind: 'agent', prompt: 'docs', permissions: ['write-worktree'], postconditions: [] }],
};
`,
  });

  const summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  const addDirs = JSON.parse(await readFile(capturedAddDirs, 'utf8'));
  const gitCommonDir = resolve(summary.worktree, await git(summary.worktree, 'rev-parse', '--git-common-dir'));

  assert.equal(summary.worktree, join(dirname(root), '.loop-worktrees', 'ss-demo-feature'));
  assert.ok(
    addDirs.includes(gitCommonDir),
    `expected writer adapter args to include linked-worktree Git metadata ${gitCommonDir}`,
  );
  assert.equal(addDirs.filter((dir) => dir === gitCommonDir).length, 1);
});

test('a writer adapter receives the in-checkout Git dir in no-worktree mode', async (t) => {
  const capturedAddDirs = join(await mkdtemp(join(tmpdir(), 'loop-capture-')), 'add-dirs.json');
  const captureScript = `require('node:fs').writeFileSync(${JSON.stringify(capturedAddDirs)}, process.argv[1]);`;
  const { root, workItem } = await repoFixture({
    config: `export default {
  worktrees: false,
  adapters: {
    capture: {
      command({ addDirs }) {
        return { command: process.execPath, args: ['-e', ${JSON.stringify(captureScript)}, JSON.stringify(addDirs)] };
      },
    },
  },
  engines: { default: 'capture' },
  phases: [{ name: 'capture', kind: 'agent', prompt: 'docs', permissions: ['write-worktree'], postconditions: [] }],
};
`,
  });
  t.mock.method(console, 'log', () => {});

  const summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  const addDirs = JSON.parse(await readFile(capturedAddDirs, 'utf8'));
  const gitCommonDir = resolve(root, await git(root, 'rev-parse', '--git-common-dir'));

  assert.equal(summary.worktree, root);
  assert.equal(addDirs.filter((dir) => dir === gitCommonDir).length, 1);
  assert.equal(addDirs[0], root);
});

test('name-only mode runs with empty TASK and TASK_FILE', async () => {
  const { root } = await repoFixture();
  const original = console.log;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  let summary;
  try {
    summary = await runLoop({
      args: { name: 'adhoc-run', cwd: root, dryRun: true, yes: true },
    });
  } finally {
    console.log = original;
  }
  assert.equal(summary.branch, 'feat/adhoc-run');
  assert.equal(summary.task, 'adhoc-run');
  assert.equal(summary.taskFile, null);

  const output = lines.join('\n');
  assert.match(output, /task\s+: adhoc-run/);
  assert.doesNotMatch(output, /task file\s+:/);
  assert.doesNotMatch(output, /Your task:\n\n/);
  assert.doesNotMatch(output, /Your task is described in/);
});

test('no identity provided throws a clear error', async () => {
  const { root } = await repoFixture();
  await assert.rejects(
    runLoop({ args: { cwd: root, dryRun: true, yes: true } }),
    /A run needs an identity: pass --name <slug>, or --task-file <path> to derive one\./,
  );
});

test('resuming with a conflicting identity flag throws an error', async () => {
  const { root, workItem } = await repoFixture({ phases: ['review'] });
  const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  await state.record({ name: 'ss-demo-feature', taskFile: workItem });

  await assert.rejects(
    runLoop({
      args: { name: 'ss-demo-feature', taskFile: 'other-file.md', cwd: root, resume: true, yes: true },
    }),
    /Saved run used task file .* cannot resume with --task-file/,
  );
});

test('resume task-file conflicts are rejected before stdin or state mutation', async () => {
  const { root } = await repoFixture();
  const realTaskFile = join(root, 'real-plan.md');
  await writeFile(realTaskFile, '# Real plan\n');
  const state = await openFixtureState(join(root, '.loop/runs'), 'x', {});
  await state.record({ name: 'x', taskFile: realTaskFile });
  const stateBefore = await readFile(state.path, 'utf8');
  const { Readable } = await import('node:stream');
  const stdin = Readable.from(['replacement from stdin\n']);
  stdin.isTTY = false;
  const currentStdin = process.stdin;
  Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });
  try {
    await assert.rejects(
      runLoop({
        args: { taskFile: '-', name: 'x', cwd: root, resume: true, yes: true, phases: ['gate'] },
      }),
      /Saved run used task file .* cannot resume with --task-file/,
    );
    assert.equal(stdin.readableEnded, false, 'conflicting stdin must not be consumed');
  } finally {
    Object.defineProperty(process, 'stdin', { value: currentStdin, configurable: true });
  }
  assert.equal(await readFile(state.path, 'utf8'), stateBefore, 'state.json must remain unchanged');
});

test('resume inline task conflicts are rejected before state mutation', async () => {
  const { root } = await repoFixture();
  const state = await openFixtureState(join(root, '.loop/runs'), 'x', {});
  await state.record({ name: 'x', task: 'original requirements' });
  const stateBefore = await readFile(state.path, 'utf8');

  await assert.rejects(
    runLoop({
      args: {
        name: 'x',
        task: 'replacement requirements',
        cwd: root,
        resume: true,
        yes: true,
        phases: ['gate'],
      },
    }),
    /Saved run used task "original requirements"; cannot resume with --task "replacement requirements"\./,
  );

  assert.equal(await readFile(state.path, 'utf8'), stateBefore, 'state.json must remain unchanged');
});

test('task-file - reads stdin, writes to RUN_DIR/task.md, and previews a fresh stdin task on dry-run resume', async () => {
  const { root } = await repoFixture();
  const { Readable } = await import('node:stream');
  const oldStdin = process.stdin;
  let summary;
  try {
    const stream = Readable.from(['spec from stdin\n']);
    stream.isTTY = false;
    Object.defineProperty(process, 'stdin', { value: stream, configurable: true });
    summary = await runLoop({
      args: { taskFile: '-', name: 'stdin-task', cwd: root, dryRun: false, yes: true, phases: ['gate'] },
    });
    assert.equal(summary.task, 'stdin-task');
    const writtenPath = join(summary.runDir, 'task.md');
    assert.equal(summary.taskFile, writtenPath);
    const written = await readFile(writtenPath, 'utf8');
    assert.equal(written, 'spec from stdin\n');
  } finally {
    Object.defineProperty(process, 'stdin', { value: oldStdin, configurable: true });
  }

  const original = console.log;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  let resumedSummary;
  const previewStdin = Readable.from(['preview task from stdin\n']);
  previewStdin.isTTY = false;
  Object.defineProperty(process, 'stdin', { value: previewStdin, configurable: true });
  try {
    resumedSummary = await runLoop({
      args: { taskFile: '-', name: 'stdin-task', cwd: root, resume: true, dryRun: true, yes: true, phases: ['gate'] },
    });
  } finally {
    console.log = original;
    Object.defineProperty(process, 'stdin', { value: oldStdin, configurable: true });
  }
  const expectedPath = join(summary.runDir, 'task.md');
  assert.equal(resumedSummary.taskFile, expectedPath);
  assert.equal(previewStdin.readableEnded, true);
  assert.equal(await readFile(expectedPath, 'utf8'), 'spec from stdin\n');
  const resumedOutput = lines.join('\n');
  assert.ok(resumedOutput.includes(`task file : ${expectedPath}`));
});

test('task-file - with empty stdin throws an error', async () => {
  const { root } = await repoFixture();
  const { Readable } = await import('node:stream');
  const oldStdin = process.stdin;
  try {
    const stream = Readable.from([]);
    stream.isTTY = false;
    Object.defineProperty(process, 'stdin', { value: stream, configurable: true });
    await assert.rejects(
      runLoop({ args: { taskFile: '-', name: 'stdin-task', cwd: root, yes: true, phases: ['gate'] } }),
      /no data on stdin for --task-file -/,
    );
  } finally {
    Object.defineProperty(process, 'stdin', { value: oldStdin, configurable: true });
  }
});

test('task-file - confirms through an injected terminal opener with piped stdin', async () => {
  const { root } = await repoFixture();
  const { Readable } = await import('node:stream');
  const oldStdin = process.stdin;
  const openedInputs = [];
  try {
    const taskInput = Readable.from(['spec from stdin\n']);
    taskInput.isTTY = false;
    Object.defineProperty(process, 'stdin', { value: taskInput, configurable: true });
    const summary = await runLoop({
      args: { taskFile: '-', name: 'stdin-task-confirmed', cwd: root, phases: ['gate'] },
      terminalOpener: async () => {
        const input = Readable.from(openedInputs.length === 0 ? [] : ['y\n']);
        openedInputs.push(input);
        return input;
      },
    });
    assert.equal(summary.stalled, null);
    assert.equal(openedInputs.length, 2, 'terminal opener must be used for availability and confirmation');
    assert.equal(
      openedInputs.every((input) => input.destroyed),
      true,
      'terminal inputs must be closed',
    );
  } finally {
    Object.defineProperty(process, 'stdin', { value: oldStdin, configurable: true });
  }
});

test('a piped non-yes run without a controlling terminal gives an actionable error', async () => {
  const { root } = await repoFixture();
  const { Readable } = await import('node:stream');
  const oldStdin = process.stdin;
  const taskInput = Readable.from(['spec from stdin\n']);
  taskInput.isTTY = false;
  Object.defineProperty(process, 'stdin', { value: taskInput, configurable: true });
  try {
    await assert.rejects(
      runLoop({
        args: { taskFile: '-', name: 'stdin-no-terminal', cwd: root, phases: ['gate'] },
        terminalOpener: async () => {
          throw new Error('not attached to a terminal');
        },
      }),
      /no terminal available to confirm phases; re-run with --yes to run unattended/,
    );
    assert.equal(taskInput.readableEnded, false, 'task stdin must not be consumed before terminal validation');
  } finally {
    Object.defineProperty(process, 'stdin', { value: oldStdin, configurable: true });
  }
});

test('stalled resume hints preserve a named real task-file identity', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(1)'] }],
  phases: ['gate'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const taskFile = join(root, 'feature.md');
  await writeFile(taskFile, '# Feature\n');
  const original = console.log;
  const originalExitCode = process.exitCode;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  try {
    await runLoop({ args: { name: 'custom', taskFile, cwd: root, phases: ['gate'], yes: true } });
  } finally {
    console.log = original;
    process.exitCode = originalExitCode;
  }
  const resumeLine = lines.find((line) => line.startsWith('Resume:'));
  assert.equal(resumeLine, `Resume:   aloop --name custom --task-file ${taskFile} --resume`);
});

test('stalled stdin resume hints use the saved name without the materialized path', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(1)'] }],
  phases: ['gate'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const { Readable } = await import('node:stream');
  const oldStdin = process.stdin;
  const stdin = Readable.from(['spec from stdin\n']);
  stdin.isTTY = false;
  Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });
  const original = console.log;
  const originalExitCode = process.exitCode;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  try {
    await runLoop({ args: { taskFile: '-', name: 'stdin-stalled', cwd: root, phases: ['gate'], yes: true } });
  } finally {
    console.log = original;
    process.exitCode = originalExitCode;
    Object.defineProperty(process, 'stdin', { value: oldStdin, configurable: true });
  }
  const resumeLine = lines.find((line) => line.startsWith('Resume:'));
  assert.equal(resumeLine, 'Resume:   aloop --name stdin-stalled --resume');
  assert.doesNotMatch(resumeLine, /task\.md/);
});

test('hermetic settings normalize phase network and publish secret policies', async () => {
  const { root } = await repoFixture({
    config: `export default {
  hermetic: {
    runtime: 'podman',
    image: 'aloop:node',
    network: [],
    env: ['CI'],
  },
  phases: [
    { name: 'work', kind: 'agent', prompt: 'implement', hermetic: { network: ['registry-net'] } },
    { name: 'publish', kind: 'publish', hermetic: { secrets: ['GH_TOKEN'] } },
  ],
};
`,
  });
  const config = await loadConfig(root);
  assert.deepEqual(config.resolvedPhases[0].hermetic, {
    runtime: 'podman',
    image: 'aloop:node',
    networks: ['registry-net'],
    env: ['CI'],
    secrets: [],
  });
  assert.deepEqual(config.resolvedPhases[1].hermetic.secrets, ['GH_TOKEN']);
  assert.deepEqual(normalizeHermeticConfig(false).networks, []);
  assert.throws(
    () => resolvePhaseHermetic({ image: 'aloop:node', secrets: ['GH_TOKEN'] }, normalizeHermeticConfig(), 'agent'),
    /may only be declared by the publish phase/,
  );
});

test('hermetic invocation denies network by default and mounts declared paths', () => {
  const invocation = hermeticInvocation({
    settings: {
      runtime: 'docker',
      image: 'aloop:node',
      networks: [],
      env: ['CI'],
      secrets: [],
    },
    command: 'codex',
    args: ['exec', 'do it'],
    cwd: '/worktree',
    mounts: [
      { path: '/worktree', mode: 'ro' },
      { path: '/run', mode: 'rw' },
    ],
    env: { PATH: '/bin', CI: '1' },
  });
  assert.equal(invocation.command, 'docker');
  assert.deepEqual(invocation.args.slice(0, 6), ['run', '--rm', '--init', '-i', '--name', invocation.container.name]);
  assert.deepEqual(invocation.args.slice(6, 10), ['--workdir', '/worktree', '--network', 'none']);
  assert.deepEqual(invocation.env, { PATH: '/bin', CI: '1' });
  assert.ok(!invocation.args.includes('PATH'));
  assert.ok(invocation.args.includes('type=bind,src=/worktree,dst=/worktree,readonly'));
  assert.ok(invocation.args.includes('type=bind,src=/run,dst=/run'));
  assert.ok(invocation.args.includes('--env') && invocation.args.includes('CI'));
  assert.equal(invocation.args.at(-4), 'aloop:node');
  assert.deepEqual(invocation.policy.networks, []);
});

test('hermetic environment exposes only declared publish credentials', () => {
  const settings = {
    runtime: 'docker',
    image: 'aloop:node',
    networks: [],
    env: ['CI'],
    secrets: ['GH_TOKEN'],
  };
  assert.deepEqual(
    hermeticEnvironment(settings, { PATH: '/bin', CI: '1', GH_TOKEN: 'secret', AWS_SECRET_ACCESS_KEY: 'hidden' }),
    { PATH: '/bin', CI: '1', GH_TOKEN: 'secret' },
  );
  assert.throws(() => hermeticEnvironment(settings, { PATH: '/bin', CI: '1' }), /secret "GH_TOKEN" is not set/);
});

test('a hermetic agent is wrapped by the configured runtime and recorded in the snapshot', async () => {
  const runtimeLog = join(await mkdtemp(join(tmpdir(), 'loop-hermetic-')), 'runtime.json');
  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-hermetic-trees-'));
  await stubCommand(
    binDir,
    'fake-runtime',
    `import { appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
if (args[0] === 'rm' || args[0] === 'ps') process.exit(0);
appendFileSync(process.env.FAKE_RUNTIME_LOG, JSON.stringify(args) + '\\n');
const workdir = args[args.indexOf('--workdir') + 1];
const imageIndex = args.indexOf('fixture-image');
const result = spawnSync(args[imageIndex + 1], args.slice(imageIndex + 2), { cwd: workdir, env: process.env, stdio: 'inherit' });
process.exit(result.status ?? 1);
`,
  );
  const { root } = await repoFixture({
    config: `export default {
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
  hermetic: {
    runtime: 'fake-runtime',
    image: 'fixture-image',
    network: ['registry-net'],
    env: ['FAKE_RUNTIME_LOG'],
  },
  adapters: {
    fixture: {
      command: () => ({ command: process.execPath, args: ['-e', ${JSON.stringify("require('node:fs').writeFileSync('hermetic.txt', 'ran\\n')")} ] }),
    },
  },
  engines: { default: 'fixture' },
  phases: [{ name: 'work', kind: 'agent', prompt: 'implement', permissions: ['write-worktree'], hermetic: true, postconditions: [] }],
};
`,
  });
  const originalPath = process.env.PATH;
  const originalRuntimeLog = process.env.FAKE_RUNTIME_LOG;
  const originalLog = console.log;
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  process.env.FAKE_RUNTIME_LOG = runtimeLog;
  console.log = () => {};
  let summary;
  try {
    summary = await runLoop({ args: { name: 'hermetic', task: 'run', cwd: root, yes: true } });
  } finally {
    process.env.PATH = originalPath;
    if (originalRuntimeLog === undefined) delete process.env.FAKE_RUNTIME_LOG;
    else process.env.FAKE_RUNTIME_LOG = originalRuntimeLog;
    console.log = originalLog;
  }

  assert.equal(summary.stalled, null);
  assert.notEqual(summary.worktree, root, 'the integration path must use the default linked worktree');
  assert.equal(await readFile(join(summary.worktree, 'hermetic.txt'), 'utf8'), 'ran\n');
  const runtimeArgs = JSON.parse((await readFile(runtimeLog, 'utf8')).trim());
  assert.deepEqual(runtimeArgs.slice(0, 5), ['run', '--rm', '--init', '-i', '--name']);
  assert.deepEqual(runtimeArgs.slice(6, 10), ['--workdir', summary.worktree, '--network', 'registry-net']);
  assert.ok(runtimeArgs.some((arg) => arg === `type=bind,src=${summary.worktree},dst=${summary.worktree}`));
  assert.ok(runtimeArgs.some((arg) => arg === `type=bind,src=${join(root, '.git')},dst=${join(root, '.git')}`));
  const snapshot = JSON.parse(await readFile(join(summary.runDir, 'snapshot.json'), 'utf8'));
  assert.equal(snapshot.hermetic.runtime, 'fake-runtime');
  assert.equal(snapshot.hermetic.image, 'fixture-image');
  assert.deepEqual(snapshot.hermetic.phases[0], {
    name: 'work',
    enabled: true,
    runtime: 'fake-runtime',
    image: 'fixture-image',
    networks: ['registry-net'],
    env: ['FAKE_RUNTIME_LOG'],
    secrets: [],
  });
});

test('real hermetic runtime mounts the default worktree and enforces network policy', async (t) => {
  const capability = await detectHermeticIntegrationRuntime();
  if (!capability) {
    assert.ok(!process.env.ALOOP_HERMETIC_IMAGE, 'the configured runtime and image must be usable');
    t.skip('set ALOOP_HERMETIC_IMAGE to a local Docker/Podman image containing git, sh, and wget');
    return;
  }

  const server = createServer((request, response) => {
    response.end(request.url === '/hermetic-probe' ? 'ok\n' : 'not found\n');
  });
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', () => resolvePromise()));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-hermetic-trees-'));
  const commitCommand = [
    'git config --global --add safe.directory "$PWD"',
    'printf "committed\\n" > hermetic-commit.txt',
    'git add hermetic-commit.txt',
    'git commit -m "feat: hermetic integration commit"',
  ].join(' && ');
  const deniedNetworkCommand = `if wget -q -T 3 -O /dev/null http://127.0.0.1:${port}/hermetic-probe; then exit 1; else exit 0; fi`;
  const allowedNetworkCommand = `wget -q -T 3 -O /dev/null http://127.0.0.1:${port}/hermetic-probe`;
  const { root } = await repoFixture({
    config: `export default {
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
  adapters: {
    commit: { command: () => ({ command: 'sh', args: ['-c', ${JSON.stringify(commitCommand)}] }) },
    deny: { command: () => ({ command: 'sh', args: ['-c', ${JSON.stringify(deniedNetworkCommand)}] }) },
    allow: { command: () => ({ command: 'sh', args: ['-c', ${JSON.stringify(allowedNetworkCommand)}] }) },
  },
  engines: { default: 'commit', 'deny-network': 'deny', 'allow-network': 'allow' },
  phases: [
    { name: 'commit', kind: 'agent', prompt: 'implement', permissions: ['write-worktree'], postconditions: [], hermetic: { runtime: ${JSON.stringify(capability.runtime)}, image: ${JSON.stringify(capability.image)}, network: [] } },
    { name: 'deny-network', kind: 'agent', prompt: 'implement', permissions: ['write-worktree'], postconditions: [], hermetic: { runtime: ${JSON.stringify(capability.runtime)}, image: ${JSON.stringify(capability.image)}, network: [] } },
    { name: 'allow-network', kind: 'agent', prompt: 'implement', permissions: ['write-worktree'], postconditions: [], hermetic: { runtime: ${JSON.stringify(capability.runtime)}, image: ${JSON.stringify(capability.image)}, network: ['host'] } },
  ],
};
`,
  });

  try {
    const summary = await runLoop({
      args: { name: 'hermetic-runtime', task: 'exercise the runtime boundary', cwd: root, yes: true },
    });
    assert.equal(summary.stalled, null);
    assert.notEqual(summary.worktree, root);
    assert.equal(await readFile(join(summary.worktree, 'hermetic-commit.txt'), 'utf8'), 'committed\n');
    assert.equal(await git(summary.worktree, 'status', '--porcelain'), '');
    assert.equal(await git(summary.worktree, 'log', '-1', '--format=%s'), 'feat: hermetic integration commit');
  } finally {
    await new Promise((resolvePromise) => server.close(resolvePromise));
  }
});

test('--quiet hides setup and gate streams on the terminal but keeps them in logs', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  setup: [${JSON.stringify({ argv: [process.execPath, '-e', `console.log('SETUP-%s', 'SENTINEL')`] })}],
  gate: [${JSON.stringify({ argv: [process.execPath, '-e', `for (let i = 0; i < 1024; i++) console.log('GATE-%s-%d-%s', 'SENTINEL', i, 'x'.repeat(128))`] })}],
  phases: ['gate'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const { summary, text } = await captureTerminal(() =>
    runLoop({ args: { taskFile: workItem, cwd: root, yes: true, quiet: true } }),
  );
  assert.equal(summary.stalled, null);
  assert.doesNotMatch(text, /SETUP-SENTINEL/);
  assert.doesNotMatch(text, /GATE-SENTINEL/);
  assert.match(text, /output {4}: quiet \(heartbeat every 10m; full logs in /);
  assert.match(text, /\[\d\d:\d\d\] ── gate ─/);
  assert.match(text, /── summary ─/);
  assert.match(text, /Pipeline finished/);
  assert.match(await readFile(join(summary.runDir, 'setup.log'), 'utf8'), /SETUP-SENTINEL/);
  const gateLog = await readFile(join(summary.runDir, 'gate.log'), 'utf8');
  assert.equal(gateLog, Array.from({ length: 1024 }, (_, i) => `GATE-SENTINEL-${i}-${'x'.repeat(128)}\n`).join(''));
});

test('without --quiet, non-TTY output still streams raw gate output', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [${JSON.stringify({ argv: [process.execPath, '-e', `console.log('GATE-%s', 'SENTINEL')`] })}],
  phases: ['gate'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const { text } = await captureTerminal(() =>
    runLoop({ args: { taskFile: workItem, cwd: root, yes: true, noTui: true } }),
  );
  assert.match(text, /GATE-SENTINEL/);
  assert.doesNotMatch(text, /output {4}: quiet/);
});

test('config quiet: true is honored and --quiet disables the TUI on a TTY', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [${JSON.stringify({ argv: [process.execPath, '-e', `console.log('GATE-%s', 'SENTINEL')`] })}],
  phases: ['gate'],
  quiet: true,
  heartbeatMinutes: 0,
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const originalTTY = process.stdout.isTTY;
  process.stdout.isTTY = true;
  let result;
  try {
    result = await captureTerminal(() => runLoop({ args: { taskFile: workItem, cwd: root, yes: true } }));
  } finally {
    process.stdout.isTTY = originalTTY;
  }
  assert.doesNotMatch(result.text, /\x1b\[2J/, 'the TUI must not paint');
  assert.doesNotMatch(result.text, /GATE-SENTINEL/);
  assert.match(result.text, /output {4}: quiet \(heartbeat off;/);
});

test('--no-quiet overrides config quiet: true', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [${JSON.stringify({ argv: [process.execPath, '-e', `console.log('GATE-%s', 'SENTINEL')`] })}],
  phases: ['gate'],
  quiet: true,
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const { text } = await captureTerminal(() =>
    runLoop({ args: { taskFile: workItem, cwd: root, yes: true, noTui: true, noQuiet: true } }),
  );
  assert.match(text, /GATE-SENTINEL/);
});

test('a stalled run under --quiet still prints the stall report with the output tail', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [${JSON.stringify({ argv: [process.execPath, '-e', `console.log('STALL-%s', 'TAIL'); process.exit(1)`] })}],
  phases: ['gate'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const { summary, text } = await captureTerminal(() =>
    runLoop({ args: { taskFile: workItem, cwd: root, yes: true, quiet: true } }),
  );
  assert.equal(summary.stalled.phase, 'gate');
  assert.match(text, /✗ stalled in "gate"/);
  assert.match(text, /STALL-TAIL/);
  assert.match(text, /Resume: {3}aloop/);
});

test('on-repeat requires a configured judge and preserves misconfiguration errors', async () => {
  for (const judge of [undefined, null, {}]) {
    const { root } = await repoFixture({
      config: `export default ${JSON.stringify({ gate: [{ argv: ['node', '-e', 'process.exit(0)'] }], judge })};`,
    });
    await assert.rejects(
      loadConfig(root, { judge: { onRepeat: 'continue' } }),
      judge == null
        ? /--on-repeat needs a configured judge; set `judge` in loop.config.mjs \(see docs\/judge.md\)./
        : /judge.kind must be/,
    );
  }
});

test('loadConfig validates core configuration ranges and types', async () => {
  const { root } = await repoFixture();
  for (const [options, message] of [
    [{ maxRounds: 0 }, /maxRounds.*positive integer/],
    [{ maxRounds: '3' }, /maxRounds.*positive integer/],
    [{ phases: [{ name: 'review', maxRounds: -1 }] }, /review.*maxRounds.*positive integer/],
    [{ phases: [{ name: 'review', retry: { maxRounds: 1.5 } }] }, /review.*retry.maxRounds.*positive integer/],
    [{ timeoutMs: '60m' }, /timeoutMs.*integer/],
    [{ timeoutMs: 2 ** 31 }, /timeoutMs.*2147483647/],
    [{ timeoutMs: -1 }, /timeoutMs.*integer/],
    [{ worktrees: 'false' }, /worktrees.*boolean/],
    [{ baseBranch: ' ' }, /baseBranch.*non-empty string/],
    [{ branchPrefix: false }, /branchPrefix.*string/],
    [{ runsDir: null }, /runsDir.*non-empty string/],
  ]) {
    await assert.rejects(loadConfig(root, options), message);
  }
  const disabled = await loadConfig(root, { timeoutMs: 0, branchPrefix: '' });
  assert.equal(disabled.timeoutMs, 0);
  assert.equal(disabled.branchPrefix, '');
});

test('dry-run prints argv and per-platform commands for setup and gates', async () => {
  const { root, workItem } = await repoFixture({
    config: `export default {
      setup: [{ argv: ['node', 'file with spaces.js'] }, { posix: 'echo platform-setup', windows: 'echo platform-setup' }],
      gate: [{ argv: ['node', 'ci with spaces.js'] }, { posix: 'echo platform-gate', windows: 'echo platform-gate' }],
      phases: [
        'gate',
        { name: 'review', repair: [
          'address',
          { name: 'verify', kind: 'gate', commands: [{ argv: ['node', 'repair with spaces.js'] }] },
        ] },
        'address',
      ],
    };`,
  });
  const { text } = await captureTerminal(() =>
    runLoop({ args: { taskFile: workItem, cwd: root, yes: true, dryRun: true } }),
  );
  assert.match(text, /setup\s+: .*file with spaces\.js.*echo platform-setup/);
  assert.match(text, /would run: .*ci with spaces\.js.*echo platform-gate/);
  assert.doesNotMatch(text, /\[object Object\]/);
});

test('malformed verdict retries retain both engine attempts and usage', async () => {
  const script = `
const fs = require('node:fs');
const verdict = process.argv[1].split('write this JSON to ')[1].split(String.fromCharCode(96))[1];
const marker = verdict + '.attempted';
fs.writeFileSync(verdict, fs.existsSync(marker) ? '{"verdict":"APPROVED","blocking":[]}' : '{');
fs.writeFileSync(marker, '');
`;
  const { root, workItem } = await repoFixture({
    config: `export default {
      phases: [{ name: 'review', repair: [], retry: { maxAttempts: 2 } }],
      engines: { default: 'fixture' },
      adapters: { fixture: {
        command: ({ prompt }) => ({ command: process.execPath, args: ['-e', ${JSON.stringify(script)}, prompt] }),
        usage: () => ({ tokens: 10, cost: 0.25 }),
      } },
    };`,
  });
  const { summary } = await captureTerminal(() => runLoop({ args: { taskFile: workItem, cwd: root, yes: true } }));
  assert.equal(summary.stalled, null);
  const manifest = JSON.parse(await readFile(join(summary.runDir, 'manifest.json'), 'utf8'));
  const [invalid, valid] = manifest.phases;
  assert.equal(invalid.status, 'stalled');
  assert.match(invalid.failure.reason, /JSON|verdict/i);
  assert.match(invalid.promptHash, /^[0-9a-f]+$/);
  assert.equal(valid.verdict.verdict, 'APPROVED');
  assert.equal(computeRunMetrics(manifest).total.tokens, 20);
  assert.equal(computeRunMetrics(manifest).total.cost, 0.5);
});
