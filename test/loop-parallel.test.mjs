import { fastProcessIdentityEnv } from './fast-process-identity.mjs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { RunState } from '../src/state.mjs';
import { classifyRefChanges } from '../src/git.mjs';
import { publish } from '../src/publish.mjs';
import { runLoop } from '../src/pipeline.mjs';
import { APPROVED } from '../src/verdict.mjs';
import { git, repoFixture, openFixtureState, captureTerminal } from './loop-fixtures.mjs';

const exec = promisify(execFile);

function artifactRefFixture(script) {
  return repoFixture({
    config: `import { fileURLToPath } from 'node:url';
    export default {
      phases: ['pr-description'],
      adapters: { fixture: { command: ({ addDirs }) => ({ command: process.execPath, args: [
        '-e', ${JSON.stringify(script)}, fileURLToPath(new URL('.', import.meta.url)), addDirs[0],
      ] }) } },
      engines: { default: 'fixture' },
    };`,
  });
}

test('resume enforces token and dollar budgets after bookkeeping entries', async () => {
  /** @type {import('../src/types.js').ManifestEntry[]} */
  const bookkeeping = [
    { phase: 'next', kind: 'agent', status: 'stalled', engine: null },
    { phase: 'publish', kind: 'publish', status: 'stalled', engineInvoked: false },
    { phase: 'implement', kind: 'agent', status: 'completed', engineInvoked: false },
    { phase: 'review', kind: 'agent', aggregate: true },
  ];
  for (const budget of [{ tokens: 10 }, { usd: 1 }]) {
    for (const entry of bookkeeping) {
      const { root, workItem } = await repoFixture({
        config: `export default {
          phases: [{ name: 'next', kind: 'agent' }], budget: ${JSON.stringify(budget)},
        };`,
      });
      const run = await RunState.open(join(root, '.loop/runs'), 'ss-demo-feature', { branch: 'feat/ss-demo-feature' });
      run.manifest.append({ phase: 'writer', kind: 'agent', engineInvoked: true, tokens: 10, cost: 1 });
      run.manifest.append(entry);
      await run.record({ status: 'stalled' });
      await run.release();
      const { summary } = await captureTerminal(() =>
        runLoop({ args: { taskFile: workItem, cwd: root, yes: true, resume: true } }),
      );
      assert.equal(summary.stalled.reason, `budget exhausted: ${Object.keys(budget)[0]}`);
    }
  }
});

test('classifyRefChanges separates and sorts changed run refs, tags, and foreign refs', () => {
  const branch = 'feat/current';
  const own = `refs/heads/${branch}`;
  const other = 'refs/heads/feat/other';
  const base = 'refs/heads/master';
  const remote = 'refs/remotes/origin/feat/other';
  const tag = 'refs/tags/v1';
  const stash = 'refs/stash';
  /** @type {Array<[string, string | undefined, string | undefined, 'blocking' | 'ignored' | null]>} */
  const cases = [
    [own, undefined, 'new', 'blocking'],
    [own, 'old', 'new', 'blocking'],
    [own, 'old', undefined, 'blocking'],
    [tag, undefined, 'new', 'blocking'],
    [tag, 'old', 'new', 'blocking'],
    [tag, 'old', undefined, 'blocking'],
    [other, undefined, 'new', 'ignored'],
    [other, 'old', 'new', 'ignored'],
    [other, 'old', undefined, 'ignored'],
    [remote, 'old', 'new', 'ignored'],
    [base, 'old', 'new', 'ignored'],
    [stash, undefined, 'new', 'ignored'],
    ['refs/notes/commits', 'old', undefined, 'ignored'],
    [own, 'same', 'same', null],
  ];
  for (const [ref, oldSha, newSha, group] of cases) {
    const before = new Map(oldSha ? [[ref, oldSha]] : []);
    const after = new Map(newSha ? [[ref, newSha]] : []);
    assert.deepEqual(
      classifyRefChanges(before, after, { branch }),
      {
        blocking: group === 'blocking' ? [ref] : [],
        ignored: group === 'ignored' ? [ref] : [],
      },
      `${ref}: ${oldSha} → ${newSha}`,
    );
  }
  const before = new Map([
    [stash, 'old'],
    [own, 'old'],
  ]);
  const after = new Map([
    [tag, 'new'],
    [remote, 'new'],
    [other, 'new'],
  ]);
  assert.deepEqual(classifyRefChanges(before, after, { branch }), {
    blocking: [own, tag],
    ignored: [other, remote, stash],
  });
  assert.deepEqual(classifyRefChanges(before, after, { branch: '' }), {
    blocking: [tag],
    ignored: [own, other, remote, stash],
  });
});

test('artifact-only agents have no snapshot origin and stall if they change repository refs', async () => {
  const script = `
const { execFileSync } = require('node:child_process');
const snapshot = process.cwd();
if (execFileSync('git', ['remote'], { cwd: snapshot }).toString().trim()) throw new Error('unexpected snapshot remote');
execFileSync('git', ['-C', process.argv[1], 'tag', 'artifact-ref-change']);
`;
  const { root, workItem } = await repoFixture({
    config: `import { fileURLToPath } from 'node:url';
    export default {
      phases: ['pr-description'],
      adapters: { fixture: { command: () => ({ command: process.execPath, args: [
        '-e', ${JSON.stringify(script)}, fileURLToPath(new URL('.', import.meta.url)),
      ] }) } },
      engines: { default: 'fixture' },
    };`,
  });
  const { summary } = await captureTerminal(() => runLoop({ args: { taskFile: workItem, cwd: root, yes: true } }));
  assert.match(summary.stalled.reason, /changed repository refs/);
});

test('artifact-only phases warn about foreign ref changes and continue', async () => {
  const { root, workItem } = await artifactRefFixture(`
const { execFileSync } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const git = (...args) => execFileSync('git', args, { cwd: process.argv[1] }).toString().trim();
git('branch', '-D', 'deleted-branch');
git('branch', 'other-run-branch');
git('update-ref', 'refs/remotes/origin/feat/x', 'HEAD');
git('update-ref', 'refs/heads/other-run-branch', git('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'other run'));
writeFileSync(join(process.argv[2], 'pr.md'), 'Title: Fixture description\\n\\nReady to publish.\\n');
`);
  await git(root, 'branch', 'deleted-branch');
  const { summary, text } = await captureTerminal(() =>
    runLoop({ args: { taskFile: workItem, cwd: root, yes: true } }),
  );
  assert.equal(summary.stalled, null);
  const refs = ['refs/heads/deleted-branch', 'refs/heads/other-run-branch', 'refs/remotes/origin/feat/x'];
  const warning =
    /refs changed outside this run during the phase \(ignored\): refs\/heads\/deleted-branch, refs\/heads\/other-run-branch, refs\/remotes\/origin\/feat\/x/;
  assert.match(text, warning);
  assert.match(await readFile(join(summary.runDir, 'pr-description.log'), 'utf8'), warning);
  const manifest = JSON.parse(await readFile(join(summary.runDir, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.phases[0].warnings, [{ code: 'foreign-ref-change', refs }]);
});

test('artifact-only phases stall when the run branch moves while HEAD stays at the same commit', async () => {
  const { root, workItem } = await artifactRefFixture(`
const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const git = (...args) => execFileSync('git', args, { cwd: process.argv[1] }).toString().trim();
const { branch, worktree } = JSON.parse(readFileSync(join(process.argv[2], 'state.json')));
git('-C', worktree, 'checkout', '--detach');
const commit = git('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'moved run branch');
git('update-ref', 'refs/heads/' + branch, commit);
`);
  const { summary } = await captureTerminal(() => runLoop({ args: { taskFile: workItem, cwd: root, yes: true } }));
  assert.match(summary.stalled.reason, /changed repository refs: refs\/heads\/feat\/ss-demo-feature/);
});

test('artifact-only phases report the deleted run ref when HEAD no longer resolves', async () => {
  const { root, workItem } = await artifactRefFixture(`
const { execFileSync } = require('node:child_process');
execFileSync('git', ['update-ref', '-d', 'refs/heads/feat/ss-demo-feature'], { cwd: process.argv[1] });
`);
  const { summary } = await captureTerminal(() => runLoop({ args: { taskFile: workItem, cwd: root, yes: true } }));
  assert.match(summary.stalled.reason, /changed repository refs: refs\/heads\/feat\/ss-demo-feature/);
  assert.doesNotMatch(summary.stalled.reason, /advanced HEAD|null/);
});

test('parallel runs in one repository review and publish while another run commits', async () => {
  const remoteRepo = await mkdtemp(join(tmpdir(), 'loop-parallel-remote-'));
  await git(remoteRepo, 'init', '--bare');
  const script = `
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
const [phase, runsDir, name] = process.argv.slice(1);
const runDir = join(runsDir, name);
const reviewStarted = join(runsDir, 'review-started');
const implementCommitted = join(runsDir, 'implement-committed');
async function waitFor(marker) {
  const deadline = Date.now() + 10_000;
  while (!existsSync(marker)) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for ' + marker);
    await setTimeout(20);
  }
}
if (phase === 'implement') {
  if (name === 'parallel-a') await waitFor(reviewStarted);
  writeFileSync('change.txt', name);
  execFileSync('git', ['add', 'change.txt']);
  execFileSync('git', ['commit', '-m', 'feat: ' + name]);
  if (name === 'parallel-a') writeFileSync(implementCommitted, '');
} else if (phase === 'review') {
  if (name === 'parallel-b') {
    writeFileSync(reviewStarted, '');
    await waitFor(implementCommitted);
  }
  writeFileSync(join(runDir, 'verdict-round-1.json'), '{"verdict":"APPROVED","blocking":[]}');
} else {
  writeFileSync(join(runDir, 'pr.md'), 'Title: Parallel run\\n\\nReady to publish.\\n');
}
`;
  const { root, workItem } = await repoFixture({
    config: `import { execFileSync } from 'node:child_process';
    import { fileURLToPath } from 'node:url';
    const runsDir = fileURLToPath(new URL('./.loop/runs/', import.meta.url));
    const remoteRepo = ${JSON.stringify(remoteRepo)};
    const name = process.env.FIXTURE_RUN_NAME;
    const adapter = (phase) => ({ command: () => ({ command: process.execPath, args: [
      '--input-type=module', '-e', ${JSON.stringify(script)}, phase, runsDir, name,
    ] }) });
    let pullRequest = null;
    export default {
      remote: 'origin',
      gate: [{ argv: ['git', '--version'] }],
      phases: ['implement', 'gate', 'review', 'pr-description', 'publish'],
      engines: { default: 'fixture-implement', review: 'fixture-review', 'pr-description': 'fixture-description' },
      adapters: {
        'fixture-implement': adapter('implement'),
        'fixture-review': adapter('review'),
        'fixture-description': adapter('pr-description'),
      },
      publish: { backend: {
        async precheck() {},
        async view() { return pullRequest; },
        async create({ branch, base, draft }) {
          const number = name === 'parallel-a' ? 1 : 2;
          pullRequest = {
            url: 'https://example.test/pull/' + number, number, state: 'OPEN', baseRefName: base,
            isDraft: draft,
            headRefOid: execFileSync('git', ['-C', remoteRepo, 'rev-parse', 'refs/heads/' + branch], { encoding: 'utf8' }).trim(),
          };
        },
        async update() { throw new Error('unexpected update'); },
      } },
    };`,
  });
  await git(root, 'remote', 'add', 'origin', remoteRepo);

  const cli = fileURLToPath(new URL('../bin/loop.mjs', import.meta.url));
  const names = ['parallel-a', 'parallel-b'];
  const results = await Promise.all(
    names.map((name) =>
      exec(process.execPath, [cli, '--task-file', workItem, '--name', name, '-y'], {
        cwd: root,
        env: fastProcessIdentityEnv({ ...process.env, FIXTURE_RUN_NAME: name }),
        timeout: 30_000,
      }),
    ),
  );
  for (const [index, name] of names.entries()) {
    const runDir = join(root, '.loop', 'runs', name);
    const state = JSON.parse(await readFile(join(runDir, 'state.json'), 'utf8'));
    assert.equal(state.status, 'completed', results[index].stdout);
    const manifest = JSON.parse(await readFile(join(runDir, 'manifest.json'), 'utf8'));
    const review = manifest.phases.find((entry) => entry.phase === 'review' && entry.verdict?.verdict === 'APPROVED');
    const publication = manifest.phases.find((entry) => entry.phase === 'publish');
    assert.equal(review?.status, 'completed');
    assert.equal(publication?.status, 'completed');
    assert.equal(await git(remoteRepo, 'rev-parse', `refs/heads/feat/${name}`), review.verdict.sha);
  }
  const warning = /refs changed outside this run during the phase \(ignored\): .*refs\/heads\/feat\/parallel-a/;
  assert.match(await readFile(join(root, '.loop', 'runs', 'parallel-b', 'review.log'), 'utf8'), warning);
  assert.match(results[1].stdout, warning);
});

test('publish creates a new PR after a closed or merged PR and requires an open receipt', async () => {
  const runDir = await mkdtemp(join(tmpdir(), 'loop-publish-'));
  const prBodyPath = join(runDir, 'pr.md');
  await writeFile(prBodyPath, 'Title: Reused branch\n\nNew pull request.\n');
  const approvedSha = 'e'.repeat(40);
  const git = { cwd: runDir, push: async () => {}, lsRemote: async () => approvedSha };
  for (const state of ['CLOSED', 'MERGED']) {
    const oldRequest = {
      state,
      number: 7,
      headRefOid: approvedSha,
      baseRefName: 'master',
      isDraft: true,
      url: 'https://github.com/example/project/pull/7',
    };
    let receipt = oldRequest;
    const backend = {
      precheck: async () => {},
      view: async () => receipt,
      create: async () => {
        receipt = { ...oldRequest, state: 'OPEN', number: 8, url: 'https://github.com/example/project/pull/8' };
      },
      update: async () => assert.fail('a non-open pull request must never be updated'),
    };
    const options = { git, approvedSha, prBodyPath, remote: 'origin', branch: 'feat/reused', base: 'master', backend };
    const result = await publish(options);
    assert.equal(result.created, true);
    assert.equal(result.pullRequest.number, 8);
    receipt = oldRequest;
    await assert.rejects(publish({ ...options, backend: { ...backend, create: async () => {} } }), /is not open/);
  }
});

test('a new run records an existing manual checkout as unowned', async () => {
  const { root, workItem, worktreeRoot } = await repoFixture({
    config: `export default { phases: ['gate'], gate: [{ argv: [process.execPath, '--version'] }] };`,
  });
  const worktree = join(worktreeRoot, 'manual');
  await git(root, 'worktree', 'add', '-b', 'feat/ss-demo-feature', worktree, 'master');
  const { summary } = await captureTerminal(() => runLoop({ args: { taskFile: workItem, cwd: root, yes: true } }));
  assert.equal(summary.stalled, null);
  assert.equal(resolve(summary.worktree), resolve(worktree));
  const state = await openFixtureState(dirname(summary.runDir), 'ss-demo-feature', {});
  assert.equal(state.data.worktreeCreated, false);
});
