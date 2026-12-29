import './fast-process-identity.mjs';
import { stubCommand, realGit } from './stub-command.mjs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runLoop } from '../src/pipeline.mjs';
import { git, repoFixture } from './loop-fixtures.mjs';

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
