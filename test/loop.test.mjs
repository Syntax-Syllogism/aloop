import './fast-process-identity.mjs';
import { stubCommand, realGit } from './stub-command.mjs';
import { mkdtemp, mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runOperationalCommand as runCliOperationalCommand } from '../bin/loop.mjs';
import { defaults, normalizeCommandEntry, normalizeCommandList, normalizePhases, loadConfig } from '../src/config.mjs';
import { agentForPhase, engineForPhase } from '../src/adapters.mjs';
import { aggregateVerdicts, parseVerdict } from '../src/verdict.mjs';
import { GitFacade } from '../src/git.mjs';
import { githubBackend, publish } from '../src/publish.mjs';
import { runLoop } from '../src/pipeline.mjs';
import { phaseIsSkippable, publishingAttestation } from '../src/policy.mjs';
import { assessReviewRisk, normalizeReviewRouting } from '../src/review-routing.mjs';
import { APPROVED } from '../src/verdict.mjs';
import { formatPhase, withProgressOutput } from '../src/reporter.mjs';
import { watchRuns } from '../src/run-read.mjs';
import workItemPreset from '../presets/work-item/loop.config.mjs';
import maintenanceBotPreset from '../presets/maintenance-bot/loop.config.mjs';
import { git, repoFixture, createBranchWithCommit } from './loop-fixtures.mjs';

test('policy allows skipping only optional non-gate, non-verdict phases', () => {
  assert.equal(phaseIsSkippable({ optional: true, kind: 'agent' }), true);
  assert.equal(phaseIsSkippable({ optional: false, kind: 'agent' }), false);
  assert.equal(phaseIsSkippable({ optional: true, kind: 'gate' }), false);
  assert.equal(phaseIsSkippable({ optional: true, kind: 'agent', verdict: true }), false);
});

test('publishing policy requires a passing gate before the approved review', () => {
  const sha = 'a'.repeat(40);
  const state = {
    manifest: {
      entries: [
        { role: 'gate', status: 'completed', outputSha: sha },
        { role: 'verdict', status: 'completed', verdict: { verdict: APPROVED, sha } },
      ],
    },
  };
  assert.equal(publishingAttestation(state, sha), null);
  assert.match(
    publishingAttestation({ manifest: { entries: state.manifest.entries.slice(1) } }, sha).reason,
    /no passing gate receipt/,
  );
});

test('publishing waits for the aggregate verdict of a reviewer group', () => {
  const sha = 'b'.repeat(40);
  /** @type {Array<Record<string, any>>} */
  const entries = [
    { role: 'gate', status: 'completed', outputSha: sha },
    {
      role: 'verdict',
      phase: 'review',
      status: 'completed',
      reviewGroup: 'review',
      verdict: { verdict: APPROVED, sha },
    },
  ];
  assert.match(publishingAttestation({ manifest: { entries } }, sha).reason, /no completed approval/);
  entries.push({
    role: 'verdict',
    phase: 'review',
    status: 'completed',
    reviewGroup: 'review',
    aggregate: true,
    verdict: { verdict: APPROVED, sha },
  });
  assert.equal(publishingAttestation({ manifest: { entries } }, sha), null);
});

test('review routing records prevent reusing an earlier approval for the same commit', () => {
  const sha = 'a'.repeat(40);
  const state = {
    manifest: {
      entries: [
        { role: 'gate', status: 'completed', outputSha: sha },
        { role: 'verdict', status: 'completed', verdict: { verdict: APPROVED, sha } },
        { role: 'review-routing', status: 'completed', outputSha: sha, reviewerSet: ['review', 'review-2'] },
      ],
    },
  };
  assert.match(publishingAttestation(state, sha).reason, /no completed approval/);
});

test('risk assessment uses inclusive size limits, sensitive paths and binary changes', () => {
  const routing = normalizeReviewRouting({ maxFiles: 2, maxChangedLines: 4 });
  const atLimits = '1\t1\tdocs/first.md\0' + '0\t2\tdocs/tab\tand\nnewline.md\0';
  assert.deepEqual(assessReviewRisk(atLimits, routing), {
    tier: 'low',
    files: 2,
    changedLines: 4,
    binaryFiles: 0,
    sensitivePaths: [],
  });
  assert.equal(assessReviewRisk(atLimits + '0\t0\tdocs/third.md\0', routing).tier, 'high');
  assert.equal(assessReviewRisk('3\t2\tdocs/first.md\0', routing).tier, 'high');
  assert.equal(assessReviewRisk('-\t-\timage.png\0', routing).tier, 'high');
  assert.deepEqual(
    assessReviewRisk('0\t1\tauth/root.mjs\0' + '1\t0\tsrc/auth/nested/file.mjs\0', routing).sensitivePaths,
    ['auth/root.mjs', 'src/auth/nested/file.mjs'],
  );
  assert.throws(() => normalizeReviewRouting({ highReviewers: 2, lowReviewers: 2 }), /must exceed lowReviewers/);
  assert.throws(() => normalizeReviewRouting({ aggregation: 'majority' }), /must be "unanimous"/);
});

test('risk review verdict aggregation keeps each distinct blocker once', () => {
  const first = { file: 'auth/login.mjs', line: 1, issue: 'first concern' };
  const second = { file: 'auth/login.mjs', line: 1, summary: 'second concern' };
  const verdict = aggregateVerdicts([
    { reviewer: 'review', verdict: parseVerdict(JSON.stringify({ verdict: 'CHANGES_REQUESTED', blocking: [first] })) },
    {
      reviewer: 'review-2',
      verdict: parseVerdict(JSON.stringify({ verdict: 'CHANGES_REQUESTED', blocking: [first, second] })),
    },
  ]);
  assert.equal(verdict.verdict, 'CHANGES_REQUESTED');
  assert.deepEqual(
    verdict.blocking.map((finding) => finding.issue),
    ['[review] first concern', '[review-2] second concern'],
  );
});

test('reporter formats verdict rounds with singular and plural labels', () => {
  assert.equal(formatPhase({ name: 'review', rounds: 1, verdict: APPROVED }), '  ✓ review (1 round, APPROVED)');
  assert.equal(formatPhase({ name: 'review', rounds: 2, verdict: APPROVED }), '  ✓ review (2 rounds, APPROVED)');
});

test('network failures from an engine, setup, and gate report a resumable stall', async (t) => {
  const originalExitCode = process.exitCode;
  t.after(() => {
    process.exitCode = originalExitCode;
  });
  for (const phase of ['implement', 'setup', 'gate']) {
    const detail = phase === 'implement' ? 'ERROR: Reconnecting... waiting for network' : 'npm error network';
    const script = `${phase === 'implement' ? 'console.error("ERROR: Reconnecting... 2/5");' : ''}
      console.error(${JSON.stringify(detail)}); process.exitCode = 1;`;
    const argv = JSON.stringify([process.execPath, '-e', script]);
    const command =
      phase === 'implement'
        ? `engines: { default: 'codex' }, adapters: { codex: { command() {
          const [command, ...args] = ${argv};
          return { command, args };
        } } }`
        : `${phase}: [{ argv: ${argv} }]`;
    const { root, workItem } = await repoFixture({
      config: `export default { worktrees: ${phase === 'setup'}, phases: ['${phase === 'setup' ? 'gate' : phase}'],
        ${phase === 'setup' ? 'gate: [{ argv: ["git", "--version"] }],' : ''} ${command} };`,
    });
    const args = {
      cwd: root,
      taskFile: workItem,
      name: 'ss-demo-feature',
      yes: true,
      quiet: true,
      heartbeatMinutes: 0,
    };
    const logs = [];
    const progress = new PassThrough();
    progress.on('data', (chunk) => logs.push(chunk.toString()));
    const runLoopQuietly = () => withProgressOutput(progress, () => runLoop({ args }));
    const resume = `aloop --resume --name ss-demo-feature${phase === 'setup' ? '' : ` --from ${phase}`}`;
    const verifyFailure = (message) => {
      assert.ok(message.includes(`${phase} failed: network connection lost`), message);
      assert.ok(message.includes(resume), message);
    };
    const run = async () => {
      if (phase === 'gate') verifyFailure((await runLoopQuietly()).stalled.reason);
      else
        await assert.rejects(runLoopQuietly(), (error) => {
          assert.ok(error instanceof Error);
          verifyFailure(error.message);
          return true;
        });
    };
    if (phase === 'implement') {
      const watch = watchRuns({ repos: [root], sleep: run });
      try {
        assert.equal((await watch.next()).value.type, 'appeared');
        const { value: event } = await watch.next();
        assert.equal(event.type, 'network-lost');
        assert.equal(event.network.detail, detail);
      } finally {
        await watch.return();
      }
    } else await run();
    const runsDir = join(root, '.loop', 'runs');
    const saved = JSON.parse(await readFile(join(runsDir, 'ss-demo-feature', 'state.json'), 'utf8'));
    assert.equal(saved.status, 'stalled');
    assert.equal(saved.network.phase, phase);
    assert.equal(saved.network.detail, detail);
    assert.equal(saved.network.restoredAt, null);
    assert.equal(logs.join('').match(/network: .* lost its connection/g)?.length, 1);
    for (const command of ['status', 'inspect']) {
      const display = [];
      const result = await runCliOperationalCommand(
        { command, runName: 'ss-demo-feature' },
        { cwd: root, output: { log: (line) => display.push(line) } },
      );
      assert.deepEqual(result.network, saved.network);
      assert.ok(display.some((line) => line.startsWith('network : lost at ')));
    }
  }
});

test('an engine usage limit stalls with the reset time instead of a network loss', async (t) => {
  const originalExitCode = process.exitCode;
  t.after(() => {
    process.exitCode = originalExitCode;
  });
  const limit =
    'ERROR: You\u2019ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 6:25 PM.';
  // Fixture source codex printed earlier in the failed run, then the limit itself.
  const quoted = '221-    const script = `console.error("ERROR: Reconnecting... 2/5");`';
  const script = `console.log(${JSON.stringify(quoted)}); console.error(${JSON.stringify(limit)}); process.exitCode = 1;`;
  const argv = JSON.stringify([process.execPath, '-e', script]);
  const { root, workItem } = await repoFixture({
    config: `export default { worktrees: false, phases: ['implement'], engines: { default: 'codex' },
      adapters: { codex: { command() { const [command, ...args] = ${argv}; return { command, args }; } } } };`,
  });
  const args = { cwd: root, taskFile: workItem, name: 'ss-demo-feature', yes: true, quiet: true, heartbeatMinutes: 0 };
  const logs = [];
  const progress = new PassThrough();
  progress.on('data', (chunk) => logs.push(chunk.toString()));
  const watch = watchRuns({
    repos: [root],
    sleep: () =>
      assert.rejects(
        withProgressOutput(progress, () => runLoop({ args })),
        (error) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /^implement failed: codex usage limit reached \(ERROR: You/);
          assert.match(
            error.message,
            /Wait for the reset at 6:25 PM, then resume with: aloop --resume --name ss-demo-feature --from implement$/,
          );
          return true;
        },
      ),
  });
  try {
    assert.equal((await watch.next()).value.type, 'appeared');
    const { value: event } = await watch.next();
    assert.equal(event.type, 'usage-limit');
    assert.equal(event.usageLimit.resetsAt, '6:25 PM');
  } finally {
    await watch.return();
  }
  const saved = JSON.parse(await readFile(join(root, '.loop', 'runs', 'ss-demo-feature', 'state.json'), 'utf8'));
  assert.equal(saved.status, 'stalled');
  assert.equal(saved.network, undefined);
  assert.deepEqual(
    { phase: saved.usageLimit.phase, source: saved.usageLimit.source, resetsAt: saved.usageLimit.resetsAt },
    { phase: 'implement', source: 'codex', resetsAt: '6:25 PM' },
  );
  assert.match(saved.stalled.reason, /usage limit reached/);
  assert.doesNotMatch(logs.join(''), /network:/);
  assert.match(logs.join(''), /usage: codex hit its usage limit\. It resets at 6:25 PM/);
  for (const command of ['status', 'inspect']) {
    const display = [];
    const result = await runCliOperationalCommand(
      { command, runName: 'ss-demo-feature' },
      { cwd: root, output: { log: (line) => display.push(line) } },
    );
    assert.deepEqual(result.usageLimit, saved.usageLimit);
    assert.ok(
      display.some((line) => /^usage {4}: codex hit at \d\d:\d\d in implement, resets at 6:25 PM/.test(line)),
      display.join('\n'),
    );
  }
});

test('no-worktree dry run previews the switch and a fresh run branches from the selected base', async (t) => {
  const { root, workItem } = await repoFixture({ phases: ['gate'] });
  await createBranchWithCommit(root, 'alternate-base', 'base.txt', 'alternate base');
  const baseSha = await git(root, 'rev-parse', 'alternate-base');
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(line));
  const args = { cwd: root, taskFile: workItem, noWorktree: true, baseBranch: 'alternate-base', yes: true };

  const preview = await runLoop({ args: { ...args, dryRun: true } });
  assert.ok(lines.includes(`branch    : ${preview.branch} (will switch in place)`));
  assert.equal(await git(root, 'branch', '--show-current'), 'master');
  assert.equal(await new GitFacade(root).localBranchExists(preview.branch), false);

  await git(root, 'switch', '--detach', 'master');
  const summary = await runLoop({ args });
  assert.equal(summary.stalled, null);
  assert.equal(summary.worktree, root);
  assert.equal(await git(root, 'branch', '--show-current'), summary.branch);
  assert.equal(await git(root, 'rev-parse', 'HEAD'), baseSha);
  const state = JSON.parse(await readFile(join(summary.runDir, 'state.json'), 'utf8'));
  assert.equal(state.worktreeCreated, false);
});

test('no-worktree run preserves existing branch commits and resumes in the saved checkout', async (t) => {
  const { root, workItem } = await repoFixture({
    config: "export default { worktrees: false, phases: ['gate'], gate: ['git --version'] };",
  });
  const branch = 'feat/ss-demo-feature';
  await createBranchWithCommit(root, branch, 'existing.txt', 'existing work');
  const sha = await git(root, 'rev-parse', branch);
  const args = { cwd: root, taskFile: workItem, yes: true };
  t.mock.method(console, 'log', () => {});

  const first = await runLoop({ args });
  assert.equal(first.stalled, null);
  assert.equal(await git(root, 'branch', '--show-current'), branch);
  assert.equal(await git(root, 'rev-parse', 'HEAD'), sha);

  await git(root, 'switch', 'master');
  await writeFile(join(root, 'untracked.txt'), 'preserve me');
  await assert.rejects(runLoop({ args: { ...args, resume: true } }), /uncommitted changes[\s\S]*untracked\.txt/);
  assert.equal(await git(root, 'branch', '--show-current'), 'master');
  assert.equal(await readFile(join(root, 'untracked.txt'), 'utf8'), 'preserve me');
  await unlink(join(root, 'untracked.txt'));

  const resumed = await runLoop({ args: { ...args, resume: true, from: 'gate' } });
  assert.equal(resumed.stalled, null);
  assert.equal(await git(root, 'branch', '--show-current'), branch);
  assert.equal(await git(root, 'rev-parse', 'HEAD'), sha);

  await writeFile(join(root, 'untracked.txt'), 'interrupted work');
  assert.equal((await runLoop({ args: { ...args, resume: true } })).stalled, null);
  assert.equal(await readFile(join(root, 'untracked.txt'), 'utf8'), 'interrupted work');
  await unlink(join(root, 'untracked.txt'));

  await git(root, 'switch', 'master');
  await git(root, 'branch', '-D', branch);
  await assert.rejects(
    runLoop({ args: { ...args, resume: true } }),
    /Run branch "feat\/ss-demo-feature" no longer exists/,
  );
  assert.equal(await new GitFacade(root).localBranchExists(branch), false);
});

test('fresh no-worktree run reports every dirty path and honors Git excludes', async () => {
  const { root, workItem } = await repoFixture({ phases: ['gate'] });
  await mkdir(join(root, 'new'));
  await writeFile(join(root, 'README.md'), 'modified');
  await writeFile(join(root, 'new', 'file.txt'), 'untracked');
  const gitFacade = new GitFacade(root);
  const dirty = await gitFacade.status(['--untracked-files=all']);

  await assert.rejects(runLoop({ args: { cwd: root, taskFile: workItem, noWorktree: true, yes: true } }), (error) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /needs a clean checkout/);
    assert.ok(error.message.includes(dirty));
    assert.match(error.message, /Commit or stash them, or run with worktrees/);
    assert.doesNotMatch(error.message, /loop\.config\.mjs|\.loop\/runs/);
    return true;
  });
  assert.equal(await gitFacade.currentBranch(), 'master');
  assert.equal(await gitFacade.localBranchExists('feat/ss-demo-feature'), false);
  assert.equal(await gitFacade.status(['--untracked-files=all']), dirty);
  await assert.rejects(readdir(join(root, '.loop', 'runs')), { code: 'ENOENT' });
});

test('no-worktree run stalls before the next agent if the checkout moves', async (t) => {
  const { root, workItem } = await repoFixture({
    config: `export default {
      worktrees: false,
      phases: [
        { name: 'first', kind: 'agent', prompt: 'implement', permissions: ['write-worktree'] },
        'implement',
      ],
      engines: { default: 'fake', first: { model: 'switcher' } },
      adapters: { fake: { command({ agent }) {
        if (agent.model !== 'switcher') throw new Error('second agent must not be invoked');
        return { command: 'git', args: ['switch', 'master'] };
      } } },
    };`,
  });
  const originalExitCode = process.exitCode;
  t.after(() => {
    process.exitCode = originalExitCode;
  });
  t.mock.method(console, 'log', () => {});
  const summary = await runLoop({ args: { cwd: root, taskFile: workItem, yes: true } });
  assert.deepEqual(
    summary.phases.map((phase) => phase.name),
    ['first'],
  );
  assert.deepEqual(summary.stalled, {
    phase: 'implement',
    reason:
      'checkout is on "master", not the run branch "feat/ss-demo-feature"; switch back with git switch feat/ss-demo-feature and resume.',
  });
  const manifest = JSON.parse(await readFile(join(summary.runDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.phases.at(-1).engineInvoked, false);
});

test('publish pushes an attested SHA and verifies a created pull request', async () => {
  const runDir = await mkdtemp(join(tmpdir(), 'loop-publish-'));
  const approvedSha = 'a'.repeat(40);
  const calls = [];
  let pullRequest = null;
  await writeFile(join(runDir, 'pr.md'), 'Title: Add the feature\n\nThis explains the change.\n');
  const result = await publish({
    git: {
      cwd: runDir,
      async push(...args) {
        calls.push(['push', ...args]);
      },
      async lsRemote(...args) {
        calls.push(['lsRemote', ...args]);
        return approvedSha;
      },
    },
    remote: 'origin',
    branch: 'feat/example',
    base: 'master',
    prBodyPath: join(runDir, 'pr.md'),
    approvedSha,
    backend: {
      async precheck() {
        calls.push(['precheck']);
      },
      async view() {
        calls.push(['view']);
        return pullRequest;
      },
      async create(options) {
        calls.push(['create', options.title, options.body]);
        pullRequest = {
          url: 'https://github.com/example/project/pull/42',
          number: 42,
          baseRefName: 'master',
          headRefOid: approvedSha,
          state: 'OPEN',
          isDraft: true,
        };
      },
      async update() {
        throw new Error('create path expected');
      },
    },
  });

  assert.equal(result.remoteSha, approvedSha);
  assert.equal(result.created, true);
  assert.equal(result.pullRequest.url, 'https://github.com/example/project/pull/42');
  assert.deepEqual(
    calls.map(([name]) => name),
    ['precheck', 'push', 'lsRemote', 'view', 'create', 'view'],
  );
  assert.equal(await readFile(join(runDir, '.aloop-pr-body.md'), 'utf8').catch(() => null), null);
});

test('hermetic publishing rejects in-process custom backends', async () => {
  const runDir = await mkdtemp(join(tmpdir(), 'loop-publish-'));
  await writeFile(join(runDir, 'pr.md'), 'Title: Hermetic backend\n\nThe backend must be isolated.\n');
  let called = false;

  await assert.rejects(
    publish({
      git: {
        cwd: runDir,
        async push() {
          called = true;
        },
        async lsRemote() {
          return 'a'.repeat(40);
        },
      },
      remote: 'origin',
      branch: 'feat/example',
      base: 'master',
      prBodyPath: join(runDir, 'pr.md'),
      approvedSha: 'a'.repeat(40),
      env: { PATH: '/bin', GH_TOKEN: 'secret' },
      backend: {
        async precheck() {},
        async view() {
          return null;
        },
        async create() {},
        async update() {},
      },
    }),
    /does not support in-process custom backends/,
  );
  assert.equal(called, false);
});

test('publish fails closed before PR creation when the remote SHA diverges', async () => {
  const runDir = await mkdtemp(join(tmpdir(), 'loop-publish-'));
  const approvedSha = 'a'.repeat(40);
  let viewed = false;
  await writeFile(join(runDir, 'pr.md'), 'Title: Divergence\n\nThe remote moved.\n');

  await assert.rejects(
    publish({
      git: {
        cwd: runDir,
        async push() {},
        async lsRemote() {
          return 'b'.repeat(40);
        },
      },
      remote: 'origin',
      branch: 'feat/example',
      base: 'master',
      prBodyPath: join(runDir, 'pr.md'),
      approvedSha,
      backend: {
        async precheck() {},
        async view() {
          viewed = true;
          return null;
        },
        async create() {},
        async update() {},
      },
    }),
    /does not match approved SHA/,
  );
  assert.equal(viewed, false);
});

test('publish updates an existing pull request instead of creating a duplicate', async () => {
  const runDir = await mkdtemp(join(tmpdir(), 'loop-publish-'));
  const approvedSha = 'c'.repeat(40);
  const calls = [];
  const existing = {
    url: 'https://github.com/example/project/pull/7',
    number: 7,
    baseRefName: 'master',
    headRefOid: approvedSha,
    state: 'OPEN',
    isDraft: true,
  };
  await writeFile(join(runDir, 'pr.md'), 'Title: Refresh the feature\n\nUpdated body.\n');

  const result = await publish({
    git: {
      cwd: runDir,
      async push() {
        calls.push('push');
      },
      async lsRemote() {
        calls.push('lsRemote');
        return approvedSha;
      },
    },
    remote: 'origin',
    branch: 'feat/example',
    base: 'master',
    prBodyPath: join(runDir, 'pr.md'),
    approvedSha,
    backend: {
      async precheck() {
        calls.push('precheck');
      },
      async view() {
        calls.push('view');
        return existing;
      },
      async create() {
        calls.push('create');
      },
      async update(options) {
        calls.push(['update', options.title]);
      },
    },
  });

  assert.equal(result.created, false);
  assert.deepEqual(calls, ['precheck', 'push', 'lsRemote', 'view', ['update', 'Refresh the feature'], 'view']);
});

test('the GitHub publish backend drives gh and verifies the created draft PR', async () => {
  const root = await mkdtemp(join(tmpdir(), 'loop-publish-repo-'));
  const remoteRepo = await mkdtemp(join(tmpdir(), 'loop-publish-remote-'));
  await git(root, 'init', '--initial-branch=master');
  await git(root, 'config', 'user.email', 'loop@example.com');
  await git(root, 'config', 'user.name', 'Loop Test');
  await writeFile(join(root, 'README.md'), '# fixture\n');
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', 'chore: init');
  await git(remoteRepo, 'init', '--bare');
  await git(root, 'remote', 'add', 'origin', remoteRepo);
  await git(root, 'checkout', '-b', 'feat/publish');
  await writeFile(join(root, 'change.txt'), 'change\n');
  await git(root, 'add', 'change.txt');
  await git(root, 'commit', '-m', 'feat: publish fixture');
  const approvedSha = await git(root, 'rev-parse', 'HEAD');
  const runDir = await mkdtemp(join(tmpdir(), 'loop-publish-run-'));
  await writeFile(join(runDir, 'pr.md'), 'Title: Publish fixture\n\nThis is a fixture PR.\n');
  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  const prState = join(runDir, 'gh-pr.json');
  await stubCommand(
    binDir,
    'gh',
    `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const [group, action] = args;
const state = process.env.FAKE_PR_STATE;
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
  writeFileSync(state, JSON.stringify({ url: 'https://github.com/example/project/pull/42', number: 42, baseRefName: 'master', headRefOid: process.env.FAKE_SHA, isDraft: true, state: 'OPEN' }) + '\\n');
  process.exit(0);
}
if (group === 'pr' && action === 'edit') process.exit(0);
process.exit(1);
`,
  );

  const originalPath = process.env.PATH;
  const originalSha = process.env.FAKE_SHA;
  const originalState = process.env.FAKE_PR_STATE;
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  process.env.FAKE_SHA = approvedSha;
  process.env.FAKE_PR_STATE = prState;
  const realGit = new GitFacade(root);
  const publishGit = {
    cwd: root,
    async remoteUrl() {
      return 'git@github.com:example/project.git';
    },
    async revParse(...args) {
      return realGit.revParse(...args);
    },
    async push(...args) {
      return realGit.push(...args);
    },
    async lsRemote(...args) {
      return realGit.lsRemote(...args);
    },
  };
  try {
    const result = await publish({
      git: publishGit,
      remote: 'origin',
      branch: 'feat/publish',
      base: 'master',
      prBodyPath: join(runDir, 'pr.md'),
      draft: true,
    });
    assert.equal(result.pullRequest.number, 42);
    assert.equal(
      await git(root, 'ls-remote', 'origin', 'refs/heads/feat/publish').then((value) => value.split(/\s+/)[0]),
      approvedSha,
    );
  } finally {
    process.env.PATH = originalPath;
    if (originalSha === undefined) delete process.env.FAKE_SHA;
    else process.env.FAKE_SHA = originalSha;
    if (originalState === undefined) delete process.env.FAKE_PR_STATE;
    else process.env.FAKE_PR_STATE = originalState;
  }
});

test('the GitHub publish backend binds every PR command to the configured remote repository', async () => {
  const root = await mkdtemp(join(tmpdir(), 'loop-publish-repo-'));
  await git(root, 'init', '--initial-branch=master');
  await git(root, 'remote', 'add', 'origin', 'git@github.com:inferred/project.git');
  await git(root, 'remote', 'add', 'publish', 'git@github.com:configured/project.git');
  const approvedSha = 'd'.repeat(40);
  const runDir = await mkdtemp(join(tmpdir(), 'loop-publish-run-'));
  await writeFile(join(runDir, 'pr.md'), 'Title: Publish fixture\n\nThis is a fixture PR.\n');
  const ghCalls = [];
  let pullRequest = null;
  const repository = 'configured/project';
  const gitFacade = {
    cwd: root,
    async remoteUrl(remote) {
      return new GitFacade(root).remoteUrl(remote);
    },
    async push() {},
    async lsRemote() {
      return approvedSha;
    },
  };
  const backend = githubBackend({
    cwd: root,
    git: gitFacade,
    runner: async (command, args) => {
      assert.equal(command, 'gh');
      ghCalls.push(args);
      if (args[0] === 'auth') return { stdout: '', stderr: '' };
      assert.equal(args[args.indexOf('--repo') + 1], repository, 'PR commands must target the configured remote');
      if (args[1] === 'view') {
        if (!pullRequest) {
          const error = new Error('no pull requests found');
          error.output = 'no pull requests found';
          throw error;
        }
        return { stdout: JSON.stringify(pullRequest), stderr: '' };
      }
      if (args[1] === 'create') {
        pullRequest = {
          url: 'https://github.com/configured/project/pull/42',
          number: 42,
          baseRefName: 'master',
          headRefOid: approvedSha,
          state: 'OPEN',
          isDraft: true,
        };
        return { stdout: '', stderr: '' };
      }
      if (args[1] === 'edit') return { stdout: '', stderr: '' };
      throw new Error(`unexpected gh args: ${args.join(' ')}`);
    },
  });

  const publishOptions = {
    git: gitFacade,
    remote: 'publish',
    branch: 'feat/publish',
    base: 'master',
    prBodyPath: join(runDir, 'pr.md'),
    approvedSha,
    backend,
  };
  await publish(publishOptions);
  await publish(publishOptions);

  assert.deepEqual(
    ghCalls.map((args) => (args[0] === 'pr' ? args[1] : args[0])),
    ['auth', 'view', 'create', 'view', 'auth', 'view', 'edit', 'view'],
  );
  for (const args of ghCalls.filter((args) => args[0] === 'pr')) {
    assert.equal(args[args.indexOf('--repo') + 1], repository);
  }
});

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

test('configured review roles use independent verdict descriptors', async () => {
  const { root } = await repoFixture({
    config: `export default {
    gate: ['git --version'],
    reviewRoles: ['security', 'api-compat', 'test-quality'],
  };`,
  });
  const config = await loadConfig(root);
  const review = config.resolvedPhases.find((phase) => phase.name === 'review');
  assert.deepEqual(
    review.reviewers.map((role) => role.name),
    ['review-security', 'review-api-compat', 'review-test-quality'],
  );
  assert.deepEqual(
    review.reviewers.map((role) => role.prompt),
    ['review-security', 'review-api', 'review-tests'],
  );
  assert.ok(review.reviewers.every((role) => role.verdict && role.permissions.includes('read-only')));
  assert.ok(
    review.reviewers.every((role) => role.role !== 'verdict'),
    'specialized reviewers must not receive task-file write access',
  );
  assert.deepEqual(
    (await loadConfig((await repoFixture()).root)).resolvedPhases.find((phase) => phase.name === 'review').reviewers,
    undefined,
  );
});

test('risk routing selects independent reviewers and sends dissent to repair', async (t) => {
  const agentScript = `
const fs = require('node:fs');
const prompt = process.argv[1];
if (prompt.includes('## Blocking findings')) {
  const verdictPath = prompt.match(/structured review verdict is recorded in \\x60([^\\x60]+)\\x60/)[1];
  const verdict = JSON.parse(fs.readFileSync(verdictPath, 'utf8'));
  if (verdict.blocking.length !== 1 || !verdict.blocking[0].issue.includes('inspect auth boundary')) process.exit(1);
  const response = prompt.match(/Write any rebuttal to \\x60([^\\x60]+)\\x60/)[1];
  fs.writeFileSync(response, 'The finding is disputed after inspection.\\n');
} else {
  const verdictPath = prompt.match(/write this JSON to \\x60([^\\x60]+)\\x60/)[1];
  const reviewPath = prompt.match(/Write your prose review to \\x60([^\\x60]+)\\x60/)[1];
  const dissent = verdictPath.endsWith('review-2-round-1.json');
  fs.writeFileSync(reviewPath, 'Review complete.\\n');
  fs.writeFileSync(verdictPath, JSON.stringify(dissent
    ? { verdict: 'CHANGES_REQUESTED', blocking: [{ file: 'src/auth/login.mjs', line: 1, issue: 'inspect auth boundary' }] }
    : { verdict: 'APPROVED' }));
}
`;
  for (const [file, tier] of [
    ['docs/guide.md', 'low'],
    ['src/auth/login.mjs', 'high'],
  ]) {
    await t.test(tier, async () => {
      const { root, workItem } = await repoFixture({
        config: `export default {
          adapters: { fake: { command({ prompt }) {
            return { command: process.execPath, args: ['-e', ${JSON.stringify(agentScript)}, prompt] };
          } } },
          engines: { default: 'fake', 'review-2': { model: 'alternate' } },
          phases: ['gate', 'review', 'address'],
          reviewRouting: { highReviewers: 3 },
          gate: ['git --version'],
          worktrees: false,
        };`,
      });
      await writeFile(join(root, '.gitignore'), '.loop/\n');
      await git(root, 'add', '-f', 'loop.config.mjs');
      await git(root, 'add', '.');
      await git(root, 'commit', '-m', 'test: configure risk routing');
      await git(root, 'switch', '-c', 'feat/ss-demo-feature');
      await mkdir(join(root, dirname(file)), { recursive: true });
      await writeFile(join(root, file), 'change\n');
      await git(root, 'add', file);
      await git(root, 'commit', '-m', 'test: add reviewed change');

      const summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
      assert.equal(summary.stalled, null);
      const manifest = JSON.parse(await readFile(join(summary.runDir, 'manifest.json'), 'utf8'));
      const high = tier === 'high';
      const reviewers = high ? ['review', 'review-2', 'review-3'] : ['review'];
      const routes = manifest.phases.filter((entry) => entry.role === 'review-routing');
      assert.equal(routes.length, high ? 2 : 1);
      for (const route of routes) {
        assert.equal(route.reviewRouting.tier, tier);
        assert.deepEqual(route.reviewRouting.sensitivePaths, high ? [file] : []);
        assert.deepEqual(route.reviewerSet, reviewers);
        const reviewed = manifest.phases.filter(
          (entry) => entry.round === route.round && entry.verdict && !entry.aggregate,
        );
        assert.deepEqual(
          reviewed.map(({ phase }) => phase),
          reviewers,
        );
        assert.ok(
          reviewed.every(({ inputSha, outputSha }) => inputSha === route.inputSha && outputSha === route.inputSha),
        );
      }
      const aggregate = manifest.phases.filter((entry) => entry.aggregate);
      assert.deepEqual(
        aggregate.map((entry) => entry.verdict.verdict),
        high ? ['CHANGES_REQUESTED', 'APPROVED'] : [],
      );
      assert.equal(manifest.phases.filter((entry) => entry.role === 'repair').length, high ? 1 : 0);
      assert.equal(publishingAttestation({ manifest: { entries: manifest.phases } }, routes.at(-1).outputSha), null);
      if (high) {
        const second = manifest.phases.find((entry) => entry.phase === 'review-2');
        assert.equal(second.engine.model, 'alternate');
        assert.ok(second.artifacts.includes('review-review-2-round-1.md'));
      }
    });
  }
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

test('specialized blockers enter repair and all reviewers approve the repaired round', async () => {
  const observeGate = {
    argv: [
      process.execPath,
      '-e',
      "const fs = require('node:fs'); const dir = './.loop/runs/ss-demo-feature/'; fs.appendFileSync(dir + 'observed-phases', require(dir + 'state.json').currentPhase + '\\n');",
    ],
  };
  const agentScript = `
const fs = require('node:fs');
const path = require('node:path');
const prompt = process.argv[1];
if (prompt.includes('## Blocking findings')) {
  const response = prompt.match(/Write any rebuttal to \\x60([^\\x60]+)\\x60/)[1];
  const runDir = path.dirname(response);
  const state = JSON.parse(fs.readFileSync(path.join(runDir, 'state.json'), 'utf8'));
  fs.appendFileSync(path.join(runDir, 'observed-phases'), state.currentPhase + '\\n');
  fs.writeFileSync(response, 'The finding is disputed after inspection.\\n');
} else {
  const verdictPath = prompt.match(/(?:write this|Write) JSON to \\x60([^\\x60]+)\\x60/)[1];
  const runDir = path.dirname(verdictPath);
  const state = JSON.parse(fs.readFileSync(path.join(runDir, 'state.json'), 'utf8'));
  if (new Date(state.phaseStartedAt).toISOString() !== state.phaseStartedAt) process.exit(2);
  fs.appendFileSync(path.join(runDir, 'observed-phases'), state.currentPhase + '\\n');
  const securityFirst = verdictPath.includes('review-security') && verdictPath.endsWith('round-1.json');
  fs.writeFileSync(verdictPath, JSON.stringify(securityFirst
    ? { verdict: 'CHANGES_REQUESTED', blocking: [{ file: 'README.md', line: 1, issue: 'inspect security boundary' }] }
    : { verdict: 'APPROVED', blocking: [] }));
}
`;
  const { root, workItem } = await repoFixture({
    config: `export default {
    adapters: { fake: { command({ prompt }) {
      return { command: process.execPath, args: ['-e', ${JSON.stringify(agentScript)}, prompt] };
    } } },
    engines: { default: { name: 'fake', model: 'implementation' }, review: { name: 'fake', model: 'reviewer' } },
    phases: ['gate', 'review', 'address'],
    reviewRoles: ['security', 'api-compat', 'test-quality'],
    gate: [${JSON.stringify(observeGate)}],
    maxRounds: 2,
    worktrees: false,
  };`,
  });
  await writeFile(join(root, '.gitignore'), '.loop/\n');
  await git(root, 'add', '-f', 'loop.config.mjs');
  await git(root, 'add', '.gitignore');
  await git(root, 'commit', '-m', 'test: configure review roles');
  const original = console.log;
  console.log = () => {};
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    console.log = original;
  }
  assert.equal(summary.stalled, null);
  assert.equal(summary.phases.find((phase) => phase.name === 'review').rounds, 2);
  const manifest = JSON.parse(await readFile(join(summary.runDir, 'manifest.json'), 'utf8'));
  const verdicts = manifest.phases.filter((entry) => entry.verdict);
  assert.deepEqual(
    verdicts.filter((entry) => entry.round === 1).map((entry) => entry.phase),
    ['review', 'review-security', 'review-api-compat', 'review-test-quality', 'review'],
  );
  assert.equal(
    verdicts.find((entry) => entry.phase === 'review-security' && entry.round === 1).verdict.verdict,
    'CHANGES_REQUESTED',
  );
  assert.equal(
    verdicts.find((entry) => entry.phase === 'review-security' && entry.round === 1).engine.model,
    'reviewer',
  );
  assert.equal(verdicts.findLast((entry) => entry.reviewerSet).verdict.verdict, 'APPROVED');
  assert.ok(manifest.phases.some((entry) => entry.phase === 'address'));
  assert.deepEqual((await readFile(join(summary.runDir, 'observed-phases'), 'utf8')).trim().split('\n'), [
    'gate',
    'review',
    'review-security',
    'review-api-compat',
    'review-test-quality',
    'address',
    'gate',
    'review',
    'review-security',
    'review-api-compat',
    'review-test-quality',
  ]);
  const saved = JSON.parse(await readFile(join(summary.runDir, 'state.json'), 'utf8'));
  assert.equal(saved.currentPhase, 'review-test-quality');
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

test('a required gate cannot be skipped interactively', async () => {
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['gate', 'publish'],
  worktreeRoot: ${JSON.stringify(await mkdtemp(join(tmpdir(), 'loop-trees-')))},
};
`,
  });
  const confirmInput = new PassThrough();
  const original = console.log;
  const originalExitCode = process.exitCode;
  const lines = [];
  console.log = (message) => {
    lines.push(String(message));
    if (String(message).includes('gate is required and cannot be skipped')) confirmInput.end('q\n');
  };
  let summary;
  try {
    const run = runLoop({ args: { taskFile: workItem, cwd: root }, confirmInput });
    confirmInput.write('n\n');
    summary = await run;
  } finally {
    console.log = original;
    process.exitCode = originalExitCode;
  }

  assert.deepEqual(summary.phases, []);
  assert.deepEqual(summary.stalled, { phase: 'gate', reason: 'required phase not run (skipped by user)' });
  assert.match(lines.join('\n'), /gate is required and cannot be skipped/);
  assert.doesNotMatch(lines.join('\n'), /── publish/);
});

test('a verdict phase cannot be skipped even when configured optional', async () => {
  const { root, workItem } = await repoFixture({
    config: `export default {
  phases: [{ name: 'review', kind: 'agent', prompt: 'review', verdict: true, optional: true }],
  worktreeRoot: ${JSON.stringify(await mkdtemp(join(tmpdir(), 'loop-trees-')))},
};
`,
  });
  const confirmInput = new PassThrough();
  const original = console.log;
  const originalExitCode = process.exitCode;
  const lines = [];
  console.log = (message) => {
    lines.push(String(message));
    if (String(message).includes('review is required and cannot be skipped')) confirmInput.end('q\n');
  };
  let summary;
  try {
    const run = runLoop({ args: { taskFile: workItem, cwd: root }, confirmInput });
    confirmInput.write('n\n');
    summary = await run;
  } finally {
    console.log = original;
    process.exitCode = originalExitCode;
  }

  assert.deepEqual(summary.phases, []);
  assert.deepEqual(summary.stalled, { phase: 'review', reason: 'required phase not run (skipped by user)' });
  assert.match(lines.join('\n'), /review is required and cannot be skipped/);
});

test('an optional docs phase can still be skipped interactively', async () => {
  const { root, workItem } = await repoFixture({
    config: `export default {
  phases: ['docs'],
  worktreeRoot: ${JSON.stringify(await mkdtemp(join(tmpdir(), 'loop-trees-')))},
};
`,
  });
  const confirmInput = new PassThrough();
  const original = console.log;
  const lines = [];
  console.log = (message) => lines.push(String(message));
  let summary;
  try {
    const run = runLoop({ args: { taskFile: workItem, cwd: root }, confirmInput });
    confirmInput.end('n\n');
    summary = await run;
  } finally {
    console.log = original;
  }

  assert.equal(summary.stalled, null);
  assert.deepEqual(summary.phases, []);
  assert.match(lines.join('\n'), /skipped docs/);
});

test('the publish phase requires a clean worktree before it runs', () => {
  const phases = normalizePhases(['publish'], { maxRounds: 3 });
  assert.equal(phases[0].requiresCleanTree, true);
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
