import './fast-process-identity.mjs';
import { stubCommand, realGit } from './stub-command.mjs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaults, normalizePhases } from '../src/config.mjs';
import { GitFacade } from '../src/git.mjs';
import { githubBackend, publish } from '../src/publish.mjs';
import { publishingAttestation } from '../src/policy.mjs';
import { APPROVED } from '../src/verdict.mjs';
import { git, repoFixture, createBranchWithCommit } from './loop-fixtures.mjs';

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

test('the publish phase requires a clean worktree before it runs', () => {
  const phases = normalizePhases(['publish'], { maxRounds: 3 });
  assert.equal(phases[0].requiresCleanTree, true);
});
