import './fast-process-identity.mjs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  adapterFor,
  engineChain,
  renderOpencodeEvent,
  resolveEngine,
  resolvePhaseAgent,
  summarizeOpencodeError,
} from '../src/adapters.mjs';
import { loadConfig } from '../src/config.mjs';
import { detectUsageLimit } from '../src/network.mjs';
import { runLoop } from '../src/index.mjs';
import { repoFixture } from './loop-fixtures.mjs';
import { stubCommand } from './stub-command.mjs';

const QUOTA =
  'ERROR: You\u2019ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 6:25 PM.';

/** @returns {any} A phase descriptor carrying only what engine resolution reads. */
const phaseNamed = (name, kind) => ({ name, kind });

async function configFor(engines, adapters = '') {
  const { root } = await repoFixture({
    config: `export default { gate: ['git --version'], engines: ${JSON.stringify(engines)}${adapters ? `, adapters: ${adapters}` : ''} };`,
  });
  return loadConfig(root);
}

test('the opencode adapter runs headless JSON on stdin and maps read-only phases to the plan agent', () => {
  const writer = adapterFor('opencode').command({
    prompt: 'do it',
    cwd: '/w',
    addDirs: [],
    permissions: ['write-worktree'],
    agent: { name: 'opencode', model: 'opencode/big-pickle#high' },
  });
  assert.equal(writer.command, 'opencode');
  assert.equal(writer.input, 'do it', 'prompt travels on stdin');
  assert.equal(writer.args.includes('do it'), false);
  assert.deepEqual(writer.args.slice(0, 3), ['run', '--format', 'json']);
  assert.ok(writer.args.includes('--auto'), 'headless runs cannot answer permission prompts');
  assert.equal(writer.args[writer.args.indexOf('--model') + 1], 'opencode/big-pickle#high');
  assert.equal(writer.args.includes('--agent'), false, 'a writer runs the default build agent');

  const reader = adapterFor('opencode').command({ prompt: 'look', cwd: '/w', addDirs: [], permissions: [] });
  assert.equal(reader.args[reader.args.indexOf('--agent') + 1], 'plan', 'read-only phases cannot edit files');

  const named = adapterFor('opencode').command({
    prompt: 'look',
    cwd: '/w',
    addDirs: [],
    permissions: [],
    agent: { name: 'opencode', agent: 'reviewer' },
  });
  assert.equal(named.args[named.args.indexOf('--agent') + 1], 'reviewer');
});

test('the opencode renderer prints progress and totals usage across steps', () => {
  assert.equal(renderOpencodeEvent({ type: 'text', part: { text: 'all done' } }).trim(), 'all done');
  assert.match(
    renderOpencodeEvent({
      type: 'tool_use',
      part: { tool: 'bash', state: { status: 'completed', input: { command: 'npm test' } } },
    }),
    /→ bash.*npm test/,
  );
  assert.match(
    renderOpencodeEvent({
      type: 'error',
      error: { type: 'provider.no-route', message: 'Model unavailable: opencode/x' },
    }),
    /✗ provider\.no-route: Model unavailable/,
  );
  assert.deepEqual(summarizeOpencodeError({ type: 'error', error: { message: 'boom' } }).isError, true);

  const renderer = adapterFor('opencode').createRenderer();
  const step = (input, output, cost) =>
    `${JSON.stringify({ type: 'step_finish', part: { tokens: { input, output, reasoning: 0 }, cost } })}\n`;
  renderer.write(step(100, 20, 0.01));
  renderer.write(step(50, 5, 0.02));
  renderer.end();
  const usage = renderer.usage();
  assert.equal(usage.tokens, 175);
  assert.ok(Math.abs(usage.cost - 0.03) < 1e-9);
});

test('opencode quota and outage errors are recognized without matching ordinary prose', () => {
  assert.equal(detectUsageLimit('Error: Free usage limit reached. Connect a provider', 'opencode').kind, 'quota');
  assert.equal(detectUsageLimit('Error: Free models unavailable', 'opencode').kind, 'unavailable');
  assert.equal(detectUsageLimit('handle the rate limit here', 'opencode'), null);
  assert.equal(detectUsageLimit('we hit a rate limit exceeded', 'opencode'), null);
  assert.equal(detectUsageLimit('  the model unavailable path is handled', 'opencode'), null);
  assert.equal(detectUsageLimit('Provider returned error 429', 'opencode'), null);
  assert.equal(detectUsageLimit('Provider returned error 429', 'opencode', { structured: true }).kind, 'quota');
  assert.equal(detectUsageLimit('Error: Free models unavailable', 'codex'), null);
});

test('engine lists normalize to a primary with fallbacks that inherit from it', async () => {
  const config = await configFor({
    default: 'claude',
    implement: [{ name: 'opencode', model: 'opencode/a' }, { model: 'opencode/b' }, 'codex'],
    review: { name: 'codex', fallbacks: ['claude'] },
  });
  assert.deepEqual(config.engines.implement, {
    name: 'opencode',
    model: 'opencode/a',
    fallbacks: [{ model: 'opencode/b' }, { name: 'codex' }],
  });
  const implement = resolvePhaseAgent(config, phaseNamed('implement', 'agent'));
  assert.deepEqual(engineChain(implement), [
    { name: 'opencode', model: 'opencode/a' },
    { name: 'opencode', model: 'opencode/b' },
    { name: 'codex' },
  ]);
  assert.deepEqual(engineChain(resolvePhaseAgent(config, phaseNamed('review', 'review'))), [
    { name: 'codex' },
    { name: 'claude' },
  ]);
  assert.deepEqual(engineChain(resolvePhaseAgent(config, phaseNamed('address', 'agent'))), [{ name: 'claude' }]);
});

test('malformed engine lists are rejected', async () => {
  await assert.rejects(configFor({ default: 'claude', implement: [] }), /implement/);
  await assert.rejects(configFor({ default: 'claude', implement: ['codex', ['claude']] }), /implement/);
  await assert.rejects(
    configFor({ default: 'claude', implement: { name: 'codex', fallbacks: 'claude' } }),
    /implement/,
  );
  const config = await configFor({ default: 'claude', implement: ['codex', 'missing'] });
  assert.throws(() => resolvePhaseAgent(config, phaseNamed('implement', 'agent')), /Unsupported engine "missing"/);
});

test('a phase override of the engine drops fallbacks written for the old engine', () => {
  const base = { name: 'opencode', model: 'a', fallbacks: [{ name: 'opencode', model: 'b' }] };
  assert.deepEqual(resolveEngine('codex', base), { name: 'codex' });
  assert.deepEqual(resolveEngine({ model: 'c' }, base), { name: 'opencode', model: 'c' });
  assert.deepEqual(resolveEngine({}, base).fallbacks, [{ name: 'opencode', model: 'b' }]);
});

test('a usage limit hands the phase to the next engine in its list', async (t) => {
  const originalExitCode = process.exitCode;
  t.after(() => {
    process.exitCode = originalExitCode;
  });
  const failing = `console.error(${JSON.stringify(QUOTA)}); process.exitCode = 1;`;
  const writing = "require('node:fs').writeFileSync('fallback.txt', 'ran\\n')";
  const { root } = await repoFixture({
    config: `export default {
  worktrees: false,
  adapters: {
    codex: { command: () => ({ command: process.execPath, args: ['-e', ${JSON.stringify(failing)}] }) },
    writer: { command: () => ({ command: process.execPath, args: ['-e', ${JSON.stringify(writing)}] }) },
  },
  engines: { default: ['codex', 'writer'] },
  phases: [{ name: 'work', kind: 'agent', prompt: 'implement', permissions: ['write-worktree'], postconditions: [] }],
};
`,
  });
  const summary = await runLoop({
    args: { name: 'fallback', task: 'run', cwd: root, yes: true, quiet: true, heartbeatMinutes: 0 },
  });
  assert.equal(summary.stalled, null);
  assert.equal(await readFile(join(root, 'fallback.txt'), 'utf8'), 'ran\n');
  const state = JSON.parse(await readFile(join(summary.runDir, 'state.json'), 'utf8'));
  assert.equal(state.usageLimit ?? null, null, 'a recovered limit does not leave the run marked');
  const manifest = JSON.parse(await readFile(join(summary.runDir, 'manifest.json'), 'utf8'));
  const attempts = (manifest.phases ?? manifest).filter((entry) => entry.phase === 'work');
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].status, 'failed');
  assert.equal(attempts[0].fallback.name, 'writer');
  assert.equal(attempts[1].status, 'completed');
  const log = await readFile(join(summary.runDir, 'logs', 'work.log'), 'utf8').catch(() => '');
  assert.ok(log === '' || /falling back to writer/.test(log), log);
});

test('a failure without a usage limit does not fall back', async (t) => {
  const originalExitCode = process.exitCode;
  t.after(() => {
    process.exitCode = originalExitCode;
  });
  const failing = "console.error('compile error'); process.exitCode = 1;";
  const writing = "require('node:fs').writeFileSync('fallback.txt', 'ran\\n')";
  const { root } = await repoFixture({
    config: `export default {
  worktrees: false,
  adapters: {
    codex: { command: () => ({ command: process.execPath, args: ['-e', ${JSON.stringify(failing)}] }) },
    writer: { command: () => ({ command: process.execPath, args: ['-e', ${JSON.stringify(writing)}] }) },
  },
  engines: { default: ['codex', 'writer'] },
  phases: [{ name: 'work', kind: 'agent', prompt: 'implement', permissions: ['write-worktree'], postconditions: [] }],
};
`,
  });
  await assert.rejects(
    runLoop({ args: { name: 'nofallback', task: 'run', cwd: root, yes: true, quiet: true, heartbeatMinutes: 0 } }),
    /compile error/,
  );
  await assert.rejects(readFile(join(root, 'fallback.txt'), 'utf8'), /ENOENT/);
});

async function withPath(binDir, operation) {
  const originalPath = process.env.PATH;
  const originalLog = console.log;
  const originalExitCode = process.exitCode;
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  console.log = () => {};
  try {
    return await operation();
  } finally {
    process.env.PATH = originalPath;
    console.log = originalLog;
    process.exitCode = originalExitCode;
  }
}

const quiet = { yes: true, quiet: true, heartbeatMinutes: 0 };
const manifestEntries = async (runDir) => {
  const manifest = JSON.parse(await readFile(join(runDir, 'manifest.json'), 'utf8'));
  return manifest.phases ?? manifest;
};

test('a fallback reviewer must write its own verdict; the failed engine verdict does not count', async (t) => {
  const originalExitCode = process.exitCode;
  t.after(() => {
    process.exitCode = originalExitCode;
  });
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({ config: 'export default {};' });
  const verdictPath = join(root, '.loop/runs/stale-fallback/verdict-round-1.json');
  // The primary writes APPROVED, then hits its quota. The fallback exits 0 and writes nothing.
  const approveThenQuota = `require('node:fs').writeFileSync(${JSON.stringify(verdictPath)}, '{"verdict":"APPROVED","blocking":[]}'); console.error(${JSON.stringify(QUOTA)}); process.exitCode = 1;`;
  await writeFile(
    join(root, 'loop.config.mjs'),
    `export default {
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['review'],
  adapters: {
    codex: { command: () => ({ command: process.execPath, args: ['-e', ${JSON.stringify(approveThenQuota)}] }) },
    silent: { command: () => ({ command: process.execPath, args: ['-e', ''] }) },
  },
  engines: { review: ['codex', 'silent'] },
};
`,
  );
  await assert.rejects(
    runLoop({ args: { name: 'stale-fallback', taskFile: workItem, cwd: root, ...quiet } }),
    /The review phase did not write a verdict/,
  );
});

test('a repair fallback still finds the review verdict the failed engine was given', async (t) => {
  const originalExitCode = process.exitCode;
  t.after(() => {
    process.exitCode = originalExitCode;
  });
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({ config: 'export default {};' });
  const verdictPath = join(root, '.loop/runs/repair-fallback/verdict-round-1.json');
  const seenPath = join(root, 'verdict-seen.txt');
  const review = `require('node:fs').writeFileSync(${JSON.stringify(verdictPath)}, JSON.stringify({ verdict: 'CHANGES_REQUESTED', blocking: [{ file: 'a.mjs', line: 1, issue: 'fix it' }] }));`;
  const quota = `console.error(${JSON.stringify(QUOTA)}); process.exitCode = 1;`;
  const check = `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(seenPath)}, String(fs.existsSync(${JSON.stringify(verdictPath)})));`;
  await writeFile(
    join(root, 'loop.config.mjs'),
    `export default {
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['review', 'address'],
  maxRounds: 2,
  adapters: {
    codex: { command: () => ({ command: process.execPath, args: ['-e', ${JSON.stringify(quota)}] }) },
    reviewer: { command: () => ({ command: process.execPath, args: ['-e', ${JSON.stringify(review)}] }) },
    checker: { command: () => ({ command: process.execPath, args: ['-e', ${JSON.stringify(check)}] }) },
  },
  engines: { review: 'reviewer', address: ['codex', 'checker'] },
};
`,
  );
  await runLoop({ args: { name: 'repair-fallback', taskFile: workItem, cwd: root, ...quiet } });
  assert.equal(await readFile(seenPath, 'utf8'), 'true', 'the repair fallback must still see the review verdict');
});

test('a usage limit followed by a failed container cleanup stops the phase instead of falling back', async (t) => {
  const originalExitCode = process.exitCode;
  t.after(() => {
    process.exitCode = originalExitCode;
  });
  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  // `ps` keeps listing the container, so its removal can never be confirmed.
  await stubCommand(
    binDir,
    'stuck-runtime',
    `import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
if (args[0] === 'rm') process.exit(0);
if (args[0] === 'ps') {
  console.log(args[args.indexOf('--filter') + 1].replace(/^name=/, ''));
  process.exit(0);
}
const workdir = args[args.indexOf('--workdir') + 1];
const imageIndex = args.indexOf('fixture-image');
const result = spawnSync(args[imageIndex + 1], args.slice(imageIndex + 2), { cwd: workdir, env: process.env, stdio: 'inherit' });
process.exit(result.status ?? 1);
`,
  );
  const failing = `console.error(${JSON.stringify(QUOTA)}); process.exitCode = 1;`;
  const writing = "require('node:fs').writeFileSync('fallback.txt', 'ran\\n')";
  const { root } = await repoFixture({
    config: `export default {
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
  hermetic: { runtime: 'stuck-runtime', image: 'fixture-image' },
  adapters: {
    codex: { command: () => ({ command: process.execPath, args: ['-e', ${JSON.stringify(failing)}] }) },
    writer: { command: () => ({ command: process.execPath, args: ['-e', ${JSON.stringify(writing)}] }) },
  },
  engines: { default: ['codex', 'writer'] },
  phases: [{ name: 'work', kind: 'agent', prompt: 'implement', permissions: ['write-worktree'], hermetic: true, postconditions: [] }],
};
`,
  });
  await assert.rejects(
    withPath(binDir, () => runLoop({ args: { name: 'cleanup', task: 'run', cwd: root, ...quiet } })),
    /usage limit/,
  );
  await assert.rejects(readFile(join(worktreeRoot, 'fallback.txt'), 'utf8'), /ENOENT/);
  const attempts = (await manifestEntries(join(root, '.loop/runs/cleanup'))).filter((entry) => entry.phase === 'work');
  assert.equal(attempts.length, 1, 'the fallback engine never ran');
  assert.equal(attempts[0].status, 'stalled');
  assert.equal(attempts[0].fallback, undefined);
});

test('command-line engine overrides drop the configured fallback chain', async () => {
  const { root, workItem } = await repoFixture({
    config: `export default { engines: { default: [{ name: 'codex', effort: 'high' }, 'claude'] }, phases: ['implement'] };`,
  });
  for (const override of [{ engine: 'codex' }, { model: 'gpt-x' }, { effort: 'low' }]) {
    const lines = [];
    const originalLog = console.log;
    console.log = (message) => lines.push(String(message));
    try {
      await runLoop({ args: { taskFile: workItem, cwd: root, dryRun: true, yes: true, ...override } });
    } finally {
      console.log = originalLog;
    }
    assert.doesNotMatch(lines.join('\n'), /→ claude|fallbacks:/, JSON.stringify(override));
  }
});

test('resuming with --override-engine drops the saved fallback chain', async (t) => {
  const originalExitCode = process.exitCode;
  t.after(() => {
    process.exitCode = originalExitCode;
  });
  // Fails with an ordinary error until the marker exists, then with a quota error.
  const failing = `const quota = require('node:fs').existsSync('quota.marker'); console.error(quota ? ${JSON.stringify(QUOTA)} : 'compile error'); process.exitCode = 1;`;
  const writing = "require('node:fs').writeFileSync('fallback.txt', 'ran\\n')";
  const { root } = await repoFixture({
    config: `export default {
  worktrees: false,
  adapters: {
    codex: { command: () => ({ command: process.execPath, args: ['-e', ${JSON.stringify(failing)}] }) },
    writer: { command: () => ({ command: process.execPath, args: ['-e', ${JSON.stringify(writing)}] }) },
  },
  engines: { default: ['codex', 'writer'] },
  phases: [{ name: 'work', kind: 'agent', prompt: 'implement', permissions: ['write-worktree'], postconditions: [] }],
};
`,
  });
  await assert.rejects(runLoop({ args: { name: 'override', task: 'run', cwd: root, ...quiet } }), /compile error/);
  await writeFile(join(root, 'quota.marker'), '');
  await assert.rejects(
    runLoop({ args: { name: 'override', resume: true, overrideEngine: true, engine: 'codex', cwd: root, ...quiet } }),
  );
  await assert.rejects(readFile(join(root, 'fallback.txt'), 'utf8'), /ENOENT/);
  const state = JSON.parse(await readFile(join(root, '.loop/runs/override/state.json'), 'utf8'));
  assert.equal(state.agentSettings.work.fallbacks, undefined);
});

test('an opencode agent that discovery cannot find is still passed with --agent', async (t) => {
  const originalExitCode = process.exitCode;
  t.after(() => {
    process.exitCode = originalExitCode;
  });
  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  const argsLog = join(binDir, 'opencode-args.json');
  await stubCommand(
    binDir,
    'opencode',
    `import('node:fs').then((fs) => fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2))));`,
  );
  const { root } = await repoFixture({
    config: `export default {
  worktrees: false,
  engines: { default: { name: 'opencode', agent: 'defined-in-opencode-json' } },
  phases: [{ name: 'work', kind: 'agent', prompt: 'implement', permissions: ['write-worktree'], postconditions: [] }],
};
`,
  });
  await withPath(binDir, () => runLoop({ args: { name: 'json-agent', task: 'run', cwd: root, ...quiet } }));
  const args = JSON.parse(await readFile(argsLog, 'utf8'));
  assert.equal(args[args.indexOf('--agent') + 1], 'defined-in-opencode-json');
});

test('a usage-limit detail is redacted before it reaches the manifest and state', async (t) => {
  const originalExitCode = process.exitCode;
  t.after(() => {
    process.exitCode = originalExitCode;
  });
  const failing = `console.error(${JSON.stringify(`${QUOTA} token=example-secret`)}); process.exitCode = 1;`;
  const { root } = await repoFixture({
    config: `export default {
  worktrees: false,
  adapters: { codex: { command: () => ({ command: process.execPath, args: ['-e', ${JSON.stringify(failing)}] }) } },
  engines: { default: 'codex' },
  phases: [{ name: 'work', kind: 'agent', prompt: 'implement', permissions: ['write-worktree'], postconditions: [] }],
};
`,
  });
  await assert.rejects(runLoop({ args: { name: 'redact', task: 'run', cwd: root, ...quiet } }));
  const runDir = join(root, '.loop/runs/redact');
  const manifest = await readFile(join(runDir, 'manifest.json'), 'utf8');
  const state = await readFile(join(runDir, 'state.json'), 'utf8');
  assert.match(manifest, /usageLimit/);
  assert.match(state, /usageLimit/);
  for (const text of [manifest, state]) {
    assert.doesNotMatch(text, /example-secret/);
    assert.match(text, /token=\[redacted\]/);
  }
});
