import './fast-process-identity.mjs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaults, normalizeCommandEntry, normalizeCommandList, normalizePhases, loadConfig } from '../src/config.mjs';
import { agentForPhase, engineForPhase } from '../src/adapters.mjs';
import { runLoop } from '../src/pipeline.mjs';
import { withProgressOutput } from '../src/reporter.mjs';
import workItemPreset from '../presets/work-item/loop.config.mjs';
import maintenanceBotPreset from '../presets/maintenance-bot/loop.config.mjs';
import { repoFixture } from './loop-fixtures.mjs';

test('normalizePhases preserves the built-in plan with an explicit repair transition', () => {
  const phases = normalizePhases(defaults.phases, { maxRounds: 3 });
  assert.deepEqual(
    phases.map((phase) => phase.name),
    ['implement', 'docs', 'gate', 'review', 'pr-description', 'publish'],
  );
  const review = phases.find((phase) => phase.name === 'review');
  assert.equal(review.maxRounds, 3);
  assert.deepEqual(
    review.repair.map((phase) => phase.name),
    ['address', 'gate'],
  );
  assert.equal(review.repair.at(-1).recheck, true, 'the trailing gate re-runs after repair');
  assert.deepEqual(review.postconditions, ['verdict-recorded']);
  assert.deepEqual(review.permissions, ['read-only']);
  assert.deepEqual(review.repair[0].permissions, ['write-worktree']);
  assert.deepEqual(phases.find((phase) => phase.name === 'implement').permissions, ['write-worktree']);
  assert.deepEqual(phases.find((phase) => phase.name === 'publish').permissions, ['publish']);
  assert.deepEqual(phases.find((phase) => phase.name === 'implement').postconditions, ['clean-tree', 'head-advanced']);
});

test('specialized reviewers inherit the review phase hermetic setting', async () => {
  const { root } = await repoFixture({
    config: `export default {
    gate: ['git --version'],
    reviewRoles: ['security'],
    hermetic: { runtime: 'podman', image: 'aloop:node', network: [] },
    phases: [{ name: 'review', hermetic: true }],
  };`,
  });
  const review = (await loadConfig(root)).resolvedPhases[0];
  assert.deepEqual(review.reviewers[0].hermetic, review.hermetic);
});

test('review role selection rejects unknown and duplicate roles', async () => {
  for (const roles of [['unknown'], ['security', 'security']]) {
    const { root } = await repoFixture({
      config: `export default {
      gate: ['git --version'], reviewRoles: ${JSON.stringify(roles)},
    };`,
    });
    await assert.rejects(loadConfig(root), /reviewRoles.*unique roles/);
  }
});

test('the work-item preset puts docs before the gated review loop', () => {
  assert.deepEqual(workItemPreset.phases, [
    'implement',
    'docs',
    'gate',
    'review',
    'address',
    'pr-description',
    'publish',
  ]);
});

test('the maintenance-bot preset falls back across engines and skips the docs phase', () => {
  assert.ok(Array.isArray(maintenanceBotPreset.engines.default));
  assert.ok(maintenanceBotPreset.engines.default.length > 1);
  assert.deepEqual(maintenanceBotPreset.phases, [
    'implement',
    'gate',
    'review',
    'address',
    'pr-description',
    'publish',
  ]);
});

test('normalizePhases leaves an explicitly repair-free verdict phase unlooped', () => {
  const phases = normalizePhases(['review'], { maxRounds: 2 });
  assert.deepEqual(phases[0].repair, []);
});

test('normalizePhases drops the default gate recheck when address is absent', () => {
  const phases = normalizePhases(['gate', 'review'], { maxRounds: 2 });
  assert.deepEqual(
    phases.map((phase) => phase.name),
    ['gate', 'review'],
  );
  assert.deepEqual(phases[1].repair, []);
});

test('normalizePhases keeps retry attempts separate from verdict rounds', () => {
  const phases = normalizePhases(
    [{ name: 'check', kind: 'agent', verdict: true, retry: { maxAttempts: 2 }, repair: [] }],
    { maxRounds: 3 },
  );
  assert.equal(phases[0].retry.maxAttempts, 2);
  assert.equal(phases[0].maxRounds, 3);
});

test('normalizePhases resolves a standalone gate repair transition', () => {
  const phases = normalizePhases(
    [
      {
        name: 'gate',
        repair: [
          { name: 'fix-gate', kind: 'agent', role: 'repair', prompt: 'fix-gate', permissions: ['write-worktree'] },
        ],
      },
    ],
    { maxRounds: 2 },
  );
  assert.equal(phases[0].maxRounds, 2);
  assert.deepEqual(
    phases[0].repair.map((phase) => phase.name),
    ['fix-gate'],
  );
});

test('normalizePhases rejects a repair phase not named by a verdict transition', () => {
  assert.throws(
    () => normalizePhases(['address'], { maxRounds: 3 }),
    /must be declared by a phase that emits a verdict/,
  );
});

test('normalizePhases does not infer a repair loop from adjacency', () => {
  assert.throws(
    () =>
      normalizePhases(
        [
          { name: 'check', kind: 'agent', verdict: true, prompt: 'review' },
          { name: 'fix', kind: 'agent', role: 'repair', prompt: 'address' },
        ],
        { maxRounds: 3 },
      ),
    /must be declared by a phase that emits a verdict/,
  );
});

test('normalizePhases accepts an explicit custom repair transition', () => {
  const phases = normalizePhases(
    [
      { name: 'check', kind: 'agent', verdict: true, prompt: 'review', repair: ['fix'] },
      { name: 'fix', kind: 'agent', role: 'repair', prompt: 'address', postconditions: ['clean-tree'] },
    ],
    { maxRounds: 3 },
  );
  assert.deepEqual(
    phases.map((phase) => phase.name),
    ['check'],
  );
  assert.deepEqual(
    phases[0].repair.map((phase) => phase.name),
    ['fix'],
  );
});

test('normalizePhases accepts a standalone inline repair descriptor', () => {
  const phases = normalizePhases(
    [
      {
        name: 'check',
        kind: 'agent',
        verdict: true,
        prompt: 'review',
        repair: [{ name: 'fix', kind: 'agent', role: 'repair', prompt: 'address' }],
      },
    ],
    { maxRounds: 3 },
  );

  assert.deepEqual(
    phases.map((phase) => phase.name),
    ['check'],
  );
  assert.deepEqual(
    phases[0].repair.map((phase) => phase.name),
    ['fix'],
  );
  assert.equal(phases[0].repair[0].role, 'repair');
});

test('normalizePhases rejects an unknown phase name', () => {
  assert.throws(() => normalizePhases(['deploy'], { maxRounds: 3 }), /Unknown phase "deploy"/);
});

test('normalizePhases accepts a custom phase object', () => {
  const phases = normalizePhases(['implement', { name: 'perf', kind: 'gate', commands: ['echo bench'] }], {
    maxRounds: 3,
  });
  assert.equal(phases[1].kind, 'gate');
  assert.deepEqual(phases[1].commands, ['echo bench']);
  assert.equal(phases[1].optional, false);
});

test('normalizePhases makes custom phases optional only for literal true', () => {
  const phases = normalizePhases(
    [
      { name: 'explicitly-optional', kind: 'agent', optional: true },
      { name: 'string-false', kind: 'agent', optional: 'false' },
    ],
    { maxRounds: 3 },
  );
  assert.deepEqual(
    phases.map((phase) => phase.optional),
    [true, false],
  );
});

test('normalizePhases gives custom phases a safe permission default and rejects unknown permissions', () => {
  const phases = normalizePhases(
    [
      { name: 'custom', kind: 'agent' },
      { name: 'custom-gate', kind: 'gate', commands: [{ argv: ['node', '-e', 'process.exit(0)'] }] },
      { name: 'custom-publish', kind: 'publish' },
    ],
    { maxRounds: 3 },
  );
  assert.deepEqual(
    phases.map((phase) => phase.permissions),
    [['read-only'], ['read-only'], ['publish']],
  );
  assert.throws(
    () => normalizePhases([{ name: 'unsafe', kind: 'agent', permissions: ['dangerous'] }], { maxRounds: 3 }),
    /has invalid permissions; expected read-only, write-worktree, publish/,
  );
});

test('normalizePhases marks only docs optional by default', () => {
  const phases = normalizePhases(['implement', 'docs', 'gate', 'review', 'publish'], { maxRounds: 3 });
  assert.deepEqual(
    phases.map((phase) => phase.optional),
    [false, true, false, false, false],
  );
});

test('loadConfig rejects a gate phase with no commands', async () => {
  const { root } = await repoFixture({ config: 'export default { gate: [] };\n' });
  await assert.rejects(loadConfig(root), /gate phase but no gate commands/);
});

test('loadConfig rejects commit phases after the final verdict before publishing', async () => {
  const { root } = await repoFixture({
    phases: ['implement', 'gate', 'review', 'address', 'docs', 'pr-description', 'publish'],
  });
  await assert.rejects(loadConfig(root), /docs commit after the "review" verdict but before "publish" publishes/);
});

test('loadConfig accepts docs before the gated review loop', async () => {
  const { root } = await repoFixture({
    phases: ['implement', 'docs', 'gate', 'review', 'address', 'pr-description', 'publish'],
  });
  const config = await loadConfig(root);
  assert.deepEqual(
    config.resolvedPhases.map((phase) => phase.name),
    ['implement', 'docs', 'gate', 'review', 'pr-description', 'publish'],
  );
  assert.deepEqual(
    config.resolvedPhases.find((phase) => phase.name === 'review').repair.map((phase) => phase.name),
    ['address', 'gate'],
  );
});

test('loadConfig accepts commit phases after review when nothing publishes', async () => {
  const { root } = await repoFixture({ phases: ['implement', 'gate', 'review', 'address', 'docs'] });
  await assert.doesNotReject(loadConfig(root));
});

test('loadConfig accepts a publishing pipeline with no verdict phase', async () => {
  const { root } = await repoFixture({ phases: ['implement', 'gate', 'publish'] });
  await assert.doesNotReject(loadConfig(root));
});

test('loadConfig rejects custom commit-producing phases after review before publishing', async () => {
  const { root } = await repoFixture({
    phases: [
      'implement',
      'gate',
      'review',
      { name: 'generate-artifact', kind: 'agent', outputs: ['commit'] },
      'pr-description',
      'publish',
    ],
  });
  await assert.rejects(loadConfig(root), /generate-artifact commit after the "review" verdict/);
});

test('loadConfig rejects commit phases between the description and actual publish phases', async () => {
  const { root } = await repoFixture({
    phases: ['implement', 'gate', 'review', 'pr-description', 'docs', 'publish'],
  });
  await assert.rejects(loadConfig(root), /docs commit after the "review" verdict but before "publish" publishes/);
});

test('loadConfig checks an early publish against its latest preceding verdict', async () => {
  const { root } = await repoFixture({
    phases: [
      'implement',
      'gate',
      'review',
      'docs',
      'publish',
      { name: 'final-review', kind: 'agent', prompt: 'review', verdict: true, role: 'verdict', repair: [] },
    ],
  });
  await assert.rejects(loadConfig(root), /docs commit after the "review" verdict but before "publish" publishes/);
});

test('loadConfig merges overrides over the config file', async () => {
  const { root } = await repoFixture();
  const config = await loadConfig(root, { maxRounds: 7, engines: { review: 'codex' } });
  assert.equal(config.maxRounds, 7);
  assert.deepEqual(config.setup, []);
  assert.equal(config.shell, null);
  assert.equal(engineForPhase(config, 'review'), 'codex');
  assert.equal(engineForPhase(config, 'implement'), 'claude');
});

test('loadConfig exposes the preset key and defaults it to null', async () => {
  const { root } = await repoFixture({
    config: "export default { preset: 'work-item', gate: [{ argv: ['node', '-e', 'process.exit(0)'] }] };\n",
  });
  const config = await loadConfig(root);
  assert.equal(config.preset, 'work-item');
  assert.equal(defaults.preset, null);
  const invalidRoot = await repoFixture({ config: "export default { preset: '   ' };\n" });
  await assert.rejects(loadConfig(invalidRoot.root), /`preset` must be null or a non-empty string/);
});

test('loadConfig rejects an empty configured shell', async () => {
  const { root } = await repoFixture({ config: 'export default { shell: "  " };\n' });
  await assert.rejects(loadConfig(root), /`shell` must be null \(auto-detect\) or a non-empty string/);
});

test('normalizeCommandEntry accepts string, argv, and per-platform forms', () => {
  assert.deepEqual(normalizeCommandEntry('npm test', { label: 'gate', index: 0 }), {
    kind: 'shell',
    shellString: 'npm test',
    display: 'npm test',
  });
  assert.deepEqual(normalizeCommandEntry({ argv: ['npm', 'ci'] }, { label: 'setup', index: 0 }), {
    kind: 'argv',
    argv: ['npm', 'ci'],
    display: 'npm ci',
  });
  assert.deepEqual(
    normalizeCommandEntry(
      { posix: 'npm test', windows: 'npm.cmd test' },
      { label: 'gate', index: 0, platform: 'win32' },
    ),
    { kind: 'shell', shellString: 'npm.cmd test', display: 'npm.cmd test' },
  );
  assert.deepEqual(
    normalizeCommandEntry(
      { posix: 'npm test', windows: 'npm.cmd test' },
      { label: 'gate', index: 0, platform: 'linux' },
    ),
    { kind: 'shell', shellString: 'npm test', display: 'npm test' },
  );
});

test('normalizeCommandEntry tags pwsh/cmd variants with a shellHint that pins the resolved shell', () => {
  assert.deepEqual(
    normalizeCommandEntry({ posix: 'npm test', pwsh: 'npm test' }, { label: 'gate', index: 0, platform: 'win32' }),
    { kind: 'shell', shellString: 'npm test', display: 'npm test', shellHint: 'pwsh' },
  );
  assert.deepEqual(
    normalizeCommandEntry({ posix: 'npm test', cmd: 'npm test' }, { label: 'gate', index: 0, platform: 'win32' }),
    { kind: 'shell', shellString: 'npm test', display: 'npm test', shellHint: 'cmd' },
  );
  // `windows` is the generic key; it does not pin a specific shell.
  assert.deepEqual(
    normalizeCommandEntry(
      { posix: 'npm test', windows: 'npm test', pwsh: 'npm test' },
      { label: 'gate', index: 0, platform: 'win32' },
    ),
    { kind: 'shell', shellString: 'npm test', display: 'npm test' },
  );
});

test('normalizeCommandEntry rejects invalid entries with a phase-named message', () => {
  assert.throws(
    () => normalizeCommandEntry('   ', { label: 'gate', index: 2 }),
    /gate\[2\] must be a non-empty command string/,
  );
  assert.throws(
    () => normalizeCommandEntry({ argv: 'npm ci' }, { label: 'setup', index: 1 }),
    /setup\[1\]\.argv must be a non-empty array of non-empty strings/,
  );
  assert.throws(
    () => normalizeCommandEntry({ argv: [] }, { label: 'setup', index: 1 }),
    /setup\[1\]\.argv must be a non-empty array of non-empty strings/,
  );
  assert.throws(
    () => normalizeCommandEntry(42, { label: 'gate', index: 0 }),
    /gate\[0\] must be a command string, \{ argv: \[\.\.\.\] \}, or a per-platform command object/,
  );
  assert.throws(
    () => normalizeCommandEntry({}, { label: 'gate', index: 0 }),
    /gate\[0\] must define `argv` or at least one of posix, windows, pwsh, cmd/,
  );
});

test('normalizeCommandEntry fails fast when the current platform has no matching variant', () => {
  assert.throws(
    () => normalizeCommandEntry({ posix: 'npm test' }, { label: 'phases.gate.gate', index: 0, platform: 'win32' }),
    /phases\.gate\.gate\[0\] has no `windows` \(or `pwsh`\/`cmd`\) variant.*only posix defined/,
  );
  assert.throws(
    () => normalizeCommandEntry({ windows: 'npm.cmd test' }, { label: 'gate', index: 0, platform: 'linux' }),
    /gate\[0\] has no `posix` variant.*only windows defined/,
  );
});

test('normalizeCommandList validates the whole array and rejects non-array input', () => {
  assert.deepEqual(normalizeCommandList(['true', { argv: ['npm', 'test'] }], { label: 'gate' }), [
    { kind: 'shell', shellString: 'true', display: 'true' },
    { kind: 'argv', argv: ['npm', 'test'], display: 'npm test' },
  ]);
  assert.throws(() => normalizeCommandList('true', { label: 'gate' }), /`gate` must be an array of commands/);
});

test('loadConfig fails fast on a posix-only gate command when the host is Windows', async () => {
  const originalPlatform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const { root } = await repoFixture({ config: "export default { gate: [{ posix: 'npm test' }] };\n" });
    await assert.rejects(loadConfig(root), /gate\[0\] has no `windows`/);
  } finally {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  }
});

test('loadConfig accepts argv and per-platform gate commands on the current platform', async () => {
  const { root } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }, { posix: 'true', windows: 'cmd /c exit 0' }],
};
`,
  });
  const config = await loadConfig(root);
  assert.deepEqual(config.gate, [
    { argv: ['node', '-e', 'process.exit(0)'] },
    { posix: 'true', windows: 'cmd /c exit 0' },
  ]);
});

test('loadConfig validates run budget limits', async () => {
  const { root } = await repoFixture({
    config: `export default {
  budget: { tokens: 12, usd: 0.75, wallClockMs: 5000 },
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
};
`,
  });
  const config = await loadConfig(root);
  assert.deepEqual(config.budget, { tokens: 12, usd: 0.75, wallClockMs: 5000 });

  await writeFile(join(root, 'loop.config.mjs'), 'export default { budget: { tokens: 1.5 } };\n');
  await assert.rejects(loadConfig(root), /budget\.tokens.*nonnegative integer/);
});

test('loadConfig resolves and validates optional repeated-blocker judges', async () => {
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  judges: { local: { kind: 'systemone', command: ['node', 'judge.mjs'] } },
  judge: { name: 'local', onRepeat: 'continue' },
};`,
  });
  const config = await loadConfig(root);
  assert.equal(config.judge.name, 'local');
  assert.equal(config.judge.minProbability, 0.9);
  assert.equal(config.judge.timeoutMs, 180_000);
  assert.equal(config.judge.onRepeat, 'continue');
  const overridden = await loadConfig(root, { judge: { onRepeat: 'stall' } });
  assert.equal(overridden.judge.name, 'local');
  assert.equal(overridden.judge.kind, 'systemone');
  assert.deepEqual(overridden.judge.command, ['node', 'judge.mjs']);
  assert.equal(overridden.judge.onRepeat, 'stall');
  await runLoop({ args: { taskFile: workItem, cwd: root, onRepeat: 'stall', dryRun: true, yes: true } });
  await runLoop({ args: { taskFile: workItem, cwd: root, noJudge: true, onRepeat: 'stall', dryRun: true, yes: true } });
  await writeFile(
    join(root, 'loop.config.mjs'),
    `export default { gate: [{ argv: ['node', '-e', 'process.exit(0)'] }], judge: { kind: 'systemone', baseUrl: 'http://x', command: ['node', 'x'] } };`,
  );
  await assert.rejects(loadConfig(root), /exactly one of baseUrl or command/);
});

test('dry-run prints the resolved judge override without invoking its transport', async () => {
  const { root, workItem } = await repoFixture();
  const marker = join(root, 'judge-transport-called');
  const judgeScript = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'called');`;
  await writeFile(
    join(root, 'loop.config.mjs'),
    `export default {
  worktrees: false,
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  judges: {
    local: { kind: 'command', command: [process.execPath, '-e', ${JSON.stringify(judgeScript)}] },
  },
  judge: { name: 'local', onRepeat: 'stall' },
};\n`,
  );
  const original = console.log;
  const lines = [];
  console.log = (line) => lines.push(String(line));
  try {
    await runLoop({ args: { taskFile: workItem, cwd: root, onRepeat: 'continue', dryRun: true, yes: true } });
  } finally {
    console.log = original;
  }

  assert.match(lines.join('\n'), /judge\s+: local kind=command transport=command on-repeat=continue/);
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
});

test('loadConfig normalizes engine descriptors and inherits the default settings', async () => {
  const { root } = await repoFixture({
    config: `export default {
  engines: {
    default: { name: 'claude', model: 'sonnet', effort: 'high' },
    review: { name: 'codex', effort: 'medium' },
  },
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
};
`,
  });
  const config = await loadConfig(root);
  assert.deepEqual(agentForPhase(config, 'implement'), { name: 'claude', model: 'sonnet', effort: 'high' });
  assert.deepEqual(agentForPhase(config, 'review'), { name: 'codex', effort: 'medium' });
});

test('phase engine entries inherit partial settings and isolate different engines', async () => {
  const { root } = await repoFixture({
    config: `export default {
  engines: {
    default: { name: 'claude', model: 'default-model', effort: 'high' },
    docs: { model: 'cheap-model' },
    'pr-description': { effort: 'low' },
    review: { name: 'claude' },
    address: 'codex',
  },
  phases: ['implement', 'docs', 'review', 'address', 'pr-description'],
};
`,
  });
  const config = await loadConfig(root);
  assert.deepEqual(agentForPhase(config, 'docs'), { name: 'claude', model: 'cheap-model', effort: 'high' });
  assert.deepEqual(agentForPhase(config, 'pr-description'), { name: 'claude', model: 'default-model', effort: 'low' });
  assert.deepEqual(agentForPhase(config, 'review'), { name: 'claude', model: 'default-model', effort: 'high' });
  assert.deepEqual(agentForPhase(config, 'address'), { name: 'codex' });
});

test('loadConfig --phases selects custom phases as a reordered subset and keeps their settings', async () => {
  const { root } = await repoFixture({
    config: `export default {
  phases: [
    { name: 'research', kind: 'agent', prompt: 'custom-research', permissions: ['write-worktree'], outputs: ['commit'] },
    { name: 'outline', kind: 'agent', permissions: ['write-worktree'] },
    { name: 'draft', kind: 'agent', optional: true, outputs: ['commit'] },
  ],
};
`,
  });
  const config = await loadConfig(root, { phases: ['draft', 'research'] });
  assert.deepEqual(
    config.resolvedPhases.map((phase) => phase.name),
    ['draft', 'research'],
  );
  assert.equal(config.resolvedPhases[0].optional, true);
  assert.deepEqual(config.resolvedPhases[0].outputs, ['commit']);
  assert.equal(config.resolvedPhases[1].kind, 'agent');
  if (config.resolvedPhases[1].kind === 'agent') {
    assert.equal(config.resolvedPhases[1].prompt, 'custom-research');
  }
  assert.deepEqual(config.resolvedPhases[1].permissions, ['write-worktree']);
  assert.deepEqual(config.resolvedPhases[1].outputs, ['commit']);
});

test('loadConfig --phases keeps configured fields on built-in phase names', async () => {
  const { root } = await repoFixture({
    config: `export default {
  gate: [],
  phases: [
    { name: 'implement', prompt: 'custom-impl' },
    { name: 'gate', commands: ['echo per-phase'] },
  ],
};
`,
  });
  const config = await loadConfig(root, { phases: ['gate', 'implement'] });
  assert.deepEqual(
    config.resolvedPhases.map((phase) => phase.name),
    ['gate', 'implement'],
  );
  assert.equal(config.resolvedPhases[0].kind, 'gate');
  if (config.resolvedPhases[0].kind === 'gate') {
    assert.deepEqual(config.resolvedPhases[0].commands, ['echo per-phase']);
  }
  assert.equal(config.resolvedPhases[1].kind, 'agent');
  if (config.resolvedPhases[1].kind === 'agent') {
    assert.equal(config.resolvedPhases[1].prompt, 'custom-impl');
  }
});

test('loadConfig --phases pulls custom repair phases and keeps or drops gate rechecks', async () => {
  const { root } = await repoFixture({
    config: `export default {
  engines: {
    default: 'claude',
    critique: 'claude',
    revise: 'codex',
  },
  phases: [
    { name: 'research', kind: 'agent', outputs: ['commit'] },
    { name: 'fact-check', kind: 'gate', commands: ['echo fact-check'] },
    {
      name: 'critique',
      kind: 'agent',
      verdict: true,
      repair: ['revise', { name: 'fact-check', recheck: true }],
      maxRounds: 2,
    },
    { name: 'revise', kind: 'agent', role: 'repair', prompt: 'custom-revise', permissions: ['write-worktree'] },
  ],
};
`,
  });

  const withoutGate = await loadConfig(root, { phases: ['critique'] });
  assert.deepEqual(
    withoutGate.resolvedPhases.map((phase) => phase.name),
    ['critique'],
  );
  assert.deepEqual(
    withoutGate.resolvedPhases[0].repair.map((phase) => phase.name),
    ['revise'],
  );
  const [revise] = withoutGate.resolvedPhases[0].repair;
  assert.equal(revise.kind, 'agent');
  if (revise.kind === 'agent') {
    assert.equal(revise.prompt, 'custom-revise');
  }
  assert.equal(engineForPhase(withoutGate, 'revise'), 'codex');

  const withGate = await loadConfig(root, { phases: ['fact-check', 'critique'] });
  assert.deepEqual(
    withGate.resolvedPhases.map((phase) => phase.name),
    ['fact-check', 'critique'],
  );
  assert.deepEqual(
    withGate.resolvedPhases[1].repair.map((phase) => ({ name: phase.name, recheck: phase.recheck ?? false })),
    [
      { name: 'revise', recheck: false },
      { name: 'fact-check', recheck: true },
    ],
  );
  const [, recheck] = withGate.resolvedPhases[1].repair;
  assert.equal(recheck.kind, 'gate');
  if (recheck.kind === 'gate') {
    assert.deepEqual(recheck.commands, ['echo fact-check']);
  }

  const withRepairReordered = await loadConfig(root, { phases: ['revise', 'critique'] });
  assert.deepEqual(
    withRepairReordered.resolvedPhases.map((phase) => phase.name),
    ['critique'],
  );
  assert.deepEqual(
    withRepairReordered.resolvedPhases[0].repair.map((phase) => phase.name),
    ['revise'],
  );
});

test('loadConfig --phases drops a recheck of a configured built-in gate when omitted', async () => {
  const { root } = await repoFixture({
    config: `export default {
  gate: ['echo top-level'],
  phases: [
    'gate',
    {
      name: 'critique',
      kind: 'agent',
      verdict: true,
      repair: ['revise', { name: 'gate', recheck: true }],
    },
    { name: 'revise', kind: 'agent', role: 'repair', permissions: ['write-worktree'] },
  ],
};
`,
  });
  const withoutGate = await loadConfig(root, { phases: ['critique'] });
  assert.deepEqual(
    withoutGate.resolvedPhases[0].repair.map((phase) => phase.name),
    ['revise'],
  );

  const withGate = await loadConfig(root, { phases: ['gate', 'critique'] });
  assert.deepEqual(
    withGate.resolvedPhases[1].repair.map((phase) => ({ name: phase.name, recheck: phase.recheck ?? false })),
    [
      { name: 'revise', recheck: false },
      { name: 'gate', recheck: true },
    ],
  );
});

test('loadConfig --phases pulls omitted non-recheck gate repairs from config', async () => {
  const { root } = await repoFixture({
    config: `export default {
  gate: ['echo top-level'],
  phases: [
    { name: 'polish', kind: 'gate', commands: ['echo polish'] },
    { name: 'gate', commands: ['echo per-phase'] },
    {
      name: 'critique',
      kind: 'agent',
      verdict: true,
      repair: ['polish', 'gate'],
    },
  ],
};
`,
  });
  const config = await loadConfig(root, { phases: ['critique'] });
  assert.deepEqual(
    config.resolvedPhases[0].repair.map((phase) => phase.name),
    ['polish', 'gate'],
  );
  const [polish, gate] = config.resolvedPhases[0].repair;
  assert.equal(polish.kind, 'gate');
  if (polish.kind === 'gate') {
    assert.deepEqual(polish.commands, ['echo polish']);
  }
  assert.equal(gate.kind, 'gate');
  if (gate.kind === 'gate') {
    assert.deepEqual(gate.commands, ['echo per-phase']);
  }
});

test('loadConfig --phases drops a recheck of a built-in gate referenced only in repair when omitted', async () => {
  const { root } = await repoFixture({
    config: `export default {
  gate: ['echo top-level'],
  phases: [
    {
      name: 'critique',
      kind: 'agent',
      verdict: true,
      repair: ['revise', { name: 'gate', recheck: true }],
    },
    { name: 'revise', kind: 'agent', role: 'repair', permissions: ['write-worktree'] },
  ],
};
`,
  });
  const withoutGate = await loadConfig(root, { phases: ['critique'] });
  assert.deepEqual(
    withoutGate.resolvedPhases[0].repair.map((phase) => phase.name),
    ['revise'],
  );

  const withGate = await loadConfig(root, { phases: ['gate', 'critique'] });
  assert.deepEqual(
    withGate.resolvedPhases[1].repair.map((phase) => ({ name: phase.name, recheck: phase.recheck ?? false })),
    [
      { name: 'revise', recheck: false },
      { name: 'gate', recheck: true },
    ],
  );
});

test('loadConfig --phases drops an omitted inline custom gate recheck', async () => {
  const { root } = await repoFixture({
    config: `export default {
  phases: [
    {
      name: 'critique',
      kind: 'agent',
      verdict: true,
      repair: ['revise', { name: 'inline-check', kind: 'gate', commands: ['echo inline-check'], recheck: true }],
    },
    { name: 'revise', kind: 'agent', role: 'repair', permissions: ['write-worktree'] },
  ],
};
`,
  });
  const full = await loadConfig(root);
  assert.deepEqual(
    full.resolvedPhases[0].repair.map((phase) => ({ name: phase.name, recheck: phase.recheck ?? false })),
    [
      { name: 'revise', recheck: false },
      { name: 'inline-check', recheck: true },
    ],
  );
  const [, inlineCheck] = full.resolvedPhases[0].repair;
  assert.equal(inlineCheck.kind, 'gate');
  if (inlineCheck.kind === 'gate') {
    assert.deepEqual(inlineCheck.commands, ['echo inline-check']);
  }

  const withoutGate = await loadConfig(root, { phases: ['critique'] });
  assert.deepEqual(
    withoutGate.resolvedPhases[0].repair.map((phase) => phase.name),
    ['revise'],
  );
});

test('loadConfig --phases rejects an unknown name and lists configured and built-in names', async () => {
  const { root } = await repoFixture({
    config: `export default {
  phases: [
    { name: 'research', kind: 'agent' },
    { name: 'draft', kind: 'agent' },
  ],
};
`,
  });
  await assert.rejects(loadConfig(root, { phases: ['research', 'deploy'] }), (err) => {
    assert.ok(err instanceof Error);
    assert.match(err.message, /Unknown phase "deploy"/);
    assert.match(err.message, /Valid phases:/);
    for (const name of ['research', 'draft', 'implement', 'gate', 'review', 'address', 'publish']) {
      assert.match(err.message, new RegExp(`\\b${name}\\b`));
    }
    return true;
  });
});

test('loadConfig --phases with built-in names only and no configured objects behaves as before', async () => {
  const { root } = await repoFixture({
    config: `export default { gate: ['echo ok'] };\n`,
  });
  const reviewOnly = await loadConfig(root, { phases: ['review'] });
  assert.deepEqual(
    reviewOnly.resolvedPhases.map((phase) => phase.name),
    ['review'],
  );
  assert.deepEqual(reviewOnly.resolvedPhases[0].repair, []);

  const gateAndReview = await loadConfig(root, { phases: ['gate', 'review'] });
  assert.deepEqual(
    gateAndReview.resolvedPhases.map((phase) => phase.name),
    ['gate', 'review'],
  );
  assert.deepEqual(gateAndReview.resolvedPhases[1].repair, []);

  const fullLoop = await loadConfig(root, { phases: ['gate', 'review', 'address'] });
  assert.deepEqual(
    fullLoop.resolvedPhases[1].repair.map((phase) => phase.name),
    ['address', 'gate'],
  );
});
