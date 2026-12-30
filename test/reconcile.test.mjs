import './fast-process-identity.mjs';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLoopArgs, runOperationalCommand } from '../bin/loop.mjs';
import { diffTouches, matchCommits, outstandingFindings, reconcileRuns } from '../src/reconcile.mjs';
import { githubBackend } from '../src/publish.mjs';
import { runLoop } from '../src/pipeline.mjs';
import { RunState } from '../src/state.mjs';
import { git, repoFixture } from './loop-fixtures.mjs';

const LONG_AGO = '2026-01-01T00:00:00.000Z';
const NOW = () => new Date('2026-06-01T00:00:00.000Z');

/**
 * A repository with a bare `origin`, plus a publish backend that answers from
 * `pulls.json`, which each test fills in.
 */
async function reconcileFixture() {
  const { root } = await repoFixture({
    config: `import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const pulls = () => JSON.parse(readFileSync(new URL('./pulls.json', import.meta.url), 'utf8'));
export default {
  publish: { backend: {
    async listRequests({ branch, url }) {
      await globalThis.beforeListRequests?.();
      return pulls().filter((pull) => (url ? pull.url === url : pull.branch === branch));
    },
    async requestCommits({ number }) {
      return pulls().find((pull) => pull.number === number).commits;
    },
  } },
  decisionHook: {
    enabled: true,
    get spool() {
      globalThis.onSpool?.();
      return fileURLToPath(new URL('./spool.jsonl', import.meta.url));
    },
  },
};
`,
  });
  const origin = join(root, '..', 'origin.git');
  await git(root, 'init', '--bare', '--initial-branch=master', origin);
  await git(root, 'remote', 'add', 'origin', origin);
  await git(root, 'push', 'origin', 'master');
  await writeFile(join(root, '.git', 'info', 'exclude'), '/.loop/\n/loop.config.mjs\n/pulls.json\n/spool.jsonl*\n');
  await writeFile(join(root, 'pulls.json'), '[]');
  return root;
}

const setPulls = (root, pulls) => writeFile(join(root, 'pulls.json'), JSON.stringify(pulls));

async function commitOn(root, branch, file, contents, { create = false } = {}) {
  await git(root, 'checkout', ...(create ? ['-b', branch, 'master'] : [branch]));
  await writeFile(join(root, file), contents);
  await git(root, 'add', file);
  await git(root, 'commit', '-m', `feat: change ${file}`);
  const sha = await git(root, 'rev-parse', 'HEAD');
  await git(root, 'checkout', 'master');
  return sha;
}

async function pullCommit(root, sha, overrides = {}) {
  const [epoch, message] = (await git(root, 'show', '-s', '--format=%at%x00%B', sha)).split('\0');
  return { sha, authoredAt: new Date(Number(epoch) * 1000).toISOString(), message, ...overrides };
}

function pull(number, branch, commits, overrides = {}) {
  return {
    number,
    branch,
    url: `https://github.com/o/r/pull/${number}`,
    state: 'MERGED',
    baseRefName: 'master',
    headRefOid: commits.at(-1)?.sha ?? null,
    mergeCommitSha: null,
    mergedAt: LONG_AGO,
    closedAt: LONG_AGO,
    commits,
    ...overrides,
  };
}

/** A persisted run whose phases produced `shas`, one change each. */
async function savedRun(root, name, shas, { state = {}, entries = [] } = {}) {
  const dir = join(root, '.loop', 'runs', name);
  await mkdir(dir, { recursive: true });
  const base = await git(root, 'rev-parse', 'master');
  const phases = shas.map((outputSha, index) => ({
    phase: 'implement',
    status: 'completed',
    inputSha: index ? shas[index - 1] : base,
    outputSha,
  }));
  const data = {
    schemaVersion: 1,
    runId: name,
    name,
    status: 'stalled',
    branch: `feat/${name}`,
    baseBranch: 'master',
    startedAt: LONG_AGO,
    updatedAt: LONG_AGO,
    completed: ['implement'],
    stalled: { phase: 'review', reason: 'round cap reached (3)' },
    ...state,
  };
  await writeFile(join(dir, 'state.json'), JSON.stringify(data));
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({ phases: [...phases, ...entries] }));
  await writeFile(join(dir, 'snapshot.json'), JSON.stringify({ baseSha: base }));
  return dir;
}

const readState = async (dir) => JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'));
const reconcile = (root, options = {}) => reconcileRuns({ cwd: root, now: NOW, ...options });
const only = async (root, options) => (await reconcile(root, options)).runs[0];

test('reconcile previews by default, then records a merged outcome beside the stall', async () => {
  const root = await reconcileFixture();
  const sha = await commitOn(root, 'feat/demo', 'a.txt', 'a\n', { create: true });
  const dir = await savedRun(root, 'demo', [sha]);
  await setPulls(root, [pull(7, 'feat/demo', [await pullCommit(root, sha)])]);
  const before = await readFile(join(dir, 'state.json'), 'utf8');
  const manifest = await readFile(join(dir, 'manifest.json'), 'utf8');

  const preview = await only(root);
  assert.equal(preview.outcome.state, 'merged');
  assert.equal(preview.outcome.match.by, 'commit-sha');
  assert.equal(await readFile(join(dir, 'state.json'), 'utf8'), before);

  const applied = await only(root, { apply: true });
  assert.equal(applied.applied, true);
  const state = await readState(dir);
  assert.equal(state.outcome.pr.number, 7);
  assert.equal(state.status, 'stalled');
  assert.deepEqual(state.stalled, { phase: 'review', reason: 'round cap reached (3)' });
  assert.equal(state.updatedAt, LONG_AGO);
  assert.equal(await readFile(join(dir, 'manifest.json'), 'utf8'), manifest);

  assert.equal((await only(root)).skipped, 'reconciled');
  assert.equal((await only(root, { refresh: true })).outcome.state, 'merged');
});

test('a branch name alone, or only some of the commits, does not mark a run', async () => {
  const root = await reconcileFixture();
  const first = await commitOn(root, 'feat/demo', 'a.txt', 'a\n', { create: true });
  const second = await commitOn(root, 'feat/demo', 'b.txt', 'b\n');
  const other = await commitOn(root, 'feat/other', 'c.txt', 'c\n', { create: true });
  await savedRun(root, 'demo', [first, second]);

  await setPulls(root, [pull(1, 'feat/demo', [await pullCommit(root, other)])]);
  let result = await only(root, { apply: true });
  assert.equal(result.outcome, undefined);
  assert.match(result.detail, /do not contain this run's commits: #1 MERGED/);

  await setPulls(root, [pull(2, 'feat/demo', [await pullCommit(root, first)])]);
  result = await only(root, { apply: true });
  assert.equal(result.outcome, undefined);
});

test('commits rebased before the merge still match, and a closed pull request is closed', async () => {
  const root = await reconcileFixture();
  const sha = await commitOn(root, 'feat/demo', 'a.txt', 'a\n', { create: true });
  await savedRun(root, 'demo', [sha]);
  const rebased = await pullCommit(root, sha, { sha: 'f'.repeat(40) });

  await setPulls(root, [pull(3, 'feat/demo', [rebased])]);
  assert.equal((await only(root)).outcome.match.by, 'rebased-commits');

  await setPulls(root, [pull(3, 'feat/demo', [rebased], { state: 'CLOSED' })]);
  assert.equal((await only(root)).outcome.state, 'closed');

  await setPulls(root, [pull(3, 'feat/demo', [rebased], { state: 'OPEN' })]);
  const open = await only(root);
  assert.equal(open.outcome, undefined);
  assert.match(open.detail, /still open/);
});

test('commits already on the base count as merged without a pull request', async () => {
  const root = await reconcileFixture();
  const sha = await commitOn(root, 'feat/demo', 'a.txt', 'a\n', { create: true });
  await savedRun(root, 'demo', [sha]);
  await git(root, 'push', 'origin', 'feat/demo:master');
  await git(root, 'fetch', 'origin');

  const result = await only(root);
  assert.equal(result.outcome.state, 'merged');
  assert.equal(result.outcome.match.by, 'base-ancestor');
});

test('a run is abandoned only when idle, with no pull request and no branch', async () => {
  const root = await reconcileFixture();
  const sha = await commitOn(root, 'feat/demo', 'a.txt', 'a\n', { create: true });
  await savedRun(root, 'demo', [sha]);

  assert.match((await only(root)).detail, /branch still exists/);
  await git(root, 'branch', '-D', 'feat/demo');
  assert.match((await only(root, { abandonAfterDays: 1000 })).detail, /recent/);
  assert.equal((await only(root)).outcome.state, 'abandoned');

  await git(root, 'remote', 'set-url', 'origin', join(root, 'missing.git'));
  assert.equal((await only(root)).outcome, undefined, 'an unreachable remote proves nothing');
});

test('findings a merged run still carried are reported as unfixed or unclear', async () => {
  const root = await reconcileFixture();
  const lines = (marker) => Array.from({ length: 30 }, (_, i) => (i === 19 ? marker : `line ${i}`)).join('\n');
  await commitOn(root, 'feat/demo', 'same.txt', 'same\n', { create: true });
  const reviewed = await commitOn(root, 'feat/demo', 'edited.txt', lines('before'));
  const merged = await commitOn(root, 'feat/demo', 'edited.txt', lines('after'));
  const blocking = [
    { file: 'same.txt', line: 1, issue: 'untouched' },
    { file: 'edited.txt', line: 20, issue: 'near the change' },
    { file: 'edited.txt', line: 2, issue: 'far from the change' },
    { issue: 'no file' },
  ];
  await savedRun(root, 'demo', [reviewed, merged], {
    state: {
      pendingRepairs: {
        review: { round: 3, reviewedSha: reviewed, verdict: { verdict: 'CHANGES_REQUESTED', blocking } },
      },
    },
  });
  await setPulls(root, [pull(4, 'feat/demo', [await pullCommit(root, merged)])]);

  const { findings } = (await only(root)).outcome;
  assert.equal(findings.mergedSha, merged);
  assert.deepEqual(
    findings.items.map((item) => item.status),
    ['unfixed', 'unclear', 'unclear', 'unclear'],
  );
  assert.match(findings.items[1].reason, /lines near 20 changed/);
  assert.match(findings.items[2].reason, /not within 5 lines/);
});

test('applying an outcome closes the decision-hook incident and skips a locked run', async () => {
  const root = await reconcileFixture();
  const sha = await commitOn(root, 'feat/demo', 'a.txt', 'a\n', { create: true });
  const dir = await savedRun(root, 'demo', [sha]);
  await setPulls(root, [pull(5, 'feat/demo', [await pullCommit(root, sha)])]);
  const incident = { type: 'incident', key: 'k', repo: 'repo', run: 'demo', runId: 'demo' };
  await writeFile(join(root, 'spool.jsonl'), `${JSON.stringify(incident)}\n`);

  const lock = await RunState.acquireLock(dir, 'demo');
  try {
    assert.equal((await only(root, { apply: true })).skipped, 'active');
    assert.equal(await RunState.recordOutcome(dir, { state: 'merged' }, await readState(dir)), null);
  } finally {
    await RunState.releaseLock(dir, lock);
  }
  assert.equal(await RunState.recordOutcome(dir, { state: 'merged' }, { status: 'running' }), null);

  await only(root, { apply: true });
  const records = (await readFile(join(root, 'spool.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(records.at(-1).type, 'resolution');
  assert.equal(records.at(-1).outcome, 'resolved');
});

test('a refresh that finds the pull request open again clears the outcome', async () => {
  const root = await reconcileFixture();
  const sha = await commitOn(root, 'feat/demo', 'a.txt', 'a\n', { create: true });
  const dir = await savedRun(root, 'demo', [sha]);
  const commits = [await pullCommit(root, sha)];
  await setPulls(root, [pull(8, 'feat/demo', commits, { state: 'CLOSED' })]);
  await only(root, { apply: true });
  assert.equal((await readState(dir)).outcome.state, 'closed');

  // A lookup that fails says nothing about the pull request.
  await writeFile(join(root, 'pulls.json'), 'offline');
  assert.ok((await only(root, { apply: true, refresh: true })).error);
  assert.equal((await readState(dir)).outcome.state, 'closed');

  await setPulls(root, [pull(8, 'feat/demo', commits, { state: 'OPEN' })]);
  const preview = await only(root, { refresh: true });
  assert.equal(preview.clears, 'closed');
  assert.equal((await readState(dir)).outcome.state, 'closed');
  const lines = [];
  await runOperationalCommand(parseLoopArgs(['reconcile', '--refresh', '--yes']), {
    cwd: root,
    output: { log: (line) => lines.push(line) },
  });
  assert.match(lines.join('\n'), /still open.*cleared the recorded closed outcome[\s\S]*Cleared 1\./);
  assert.equal((await readState(dir)).outcome, undefined);
});

test('a run that is removed or resumed after listing does not stop the batch', async (t) => {
  const root = await reconcileFixture();
  const sha = await commitOn(root, 'feat/a', 'a.txt', 'a\n', { create: true });
  const dirs = {};
  // More runs than workers, so the last two are read after the first lookup.
  for (const name of ['a', 'b', 'c', 'd', 'e', 'f']) dirs[name] = await savedRun(root, name, [sha]);
  let changed;
  let lock;
  globalThis.beforeListRequests = () =>
    (changed ??= (async () => {
      await rm(dirs.e, { recursive: true, force: true });
      lock = await RunState.acquireLock(dirs.f, 'f');
    })());
  t.after(async () => {
    delete globalThis.beforeListRequests;
    if (lock) await RunState.releaseLock(dirs.f, lock);
  });

  const { runs } = await reconcile(root, { apply: true });
  const byName = Object.fromEntries(runs.map((run) => [run.name, run]));
  assert.equal(byName.e.skipped, 'removed');
  assert.deepEqual([byName.f.skipped, byName.f.status], ['active', 'running']);
  assert.deepEqual(
    ['a', 'b', 'c', 'd'].map((name) => byName[name].error),
    [undefined, undefined, undefined, undefined],
  );
});

test('each pull request commit vouches for only one of the run commits', () => {
  const key = '1\0one';
  const run = {
    list: [
      { sha: 'a', key },
      { sha: 'c', key },
    ],
    finalSha: 'c',
  };
  const rebased = (sha) => ({ sha, authoredAt: new Date(1000).toISOString(), message: 'one' });
  const dropped = matchCommits(run, {}, [rebased('b')]);
  assert.deepEqual([dropped.method, dropped.missing], ['partial', ['c']]);
  // An exact SHA claims its pull request commit before the key fallback.
  assert.deepEqual(matchCommits(run, {}, [rebased('a')]).missing, ['c']);
  assert.equal(matchCommits(run, {}, [rebased('b'), rebased('d')]).method, 'rebased-commits');
});

test('a commit amended inside the run is not asked of the pull request twice', async () => {
  const root = await reconcileFixture();
  const first = await commitOn(root, 'feat/demo', 'a.txt', 'a\n', { create: true });
  await git(root, 'checkout', 'feat/demo');
  await writeFile(join(root, 'a.txt'), 'amended\n');
  await git(root, 'commit', '-a', '--amend', '--no-edit');
  const amended = await git(root, 'rev-parse', 'HEAD');
  await git(root, 'checkout', 'master');
  await savedRun(root, 'demo', [first, amended]);
  await setPulls(root, [pull(9, 'feat/demo', [await pullCommit(root, amended, { sha: 'f'.repeat(40) })])]);

  const { match } = (await only(root)).outcome;
  assert.deepEqual([match.by, match.commits.runCommits], ['rebased-commits', 1]);

  // The pull request holding only the copy the run replaced is still partial.
  await setPulls(root, [pull(9, 'feat/demo', [await pullCommit(root, first)])]);
  assert.equal((await only(root)).outcome, undefined);
});

test('a run that vanishes or cannot be written fails alone', async (t) => {
  const root = await reconcileFixture();
  const sha = await commitOn(root, 'feat/a', 'a.txt', 'a\n', { create: true });
  const dirs = {};
  for (const name of ['gone', 'kept', 'stuck']) dirs[name] = await savedRun(root, name, [sha]);
  await setPulls(
    root,
    ['gone', 'kept', 'stuck'].map((name, i) => pull(i + 1, `feat/${name}`, [{ sha }])),
  );
  // A directory where the temporary file goes makes the write itself fail.
  await mkdir(join(dirs.stuck, 'state.json.tmp'));
  let removed;
  // Every run has been read by the time the first pull request lookup answers.
  globalThis.beforeListRequests = () => (removed ??= rm(dirs.gone, { recursive: true, force: true }));
  t.after(() => delete globalThis.beforeListRequests);

  const { runs } = await reconcile(root, { apply: true });
  const byName = Object.fromEntries(runs.map((run) => [run.name, run]));
  assert.equal(byName.gone.skipped, 'removed');
  assert.equal(byName.kept.applied, true);
  assert.equal(byName.stuck.applied, false);
  assert.ok(byName.stuck.error);
  assert.equal((await readState(dirs.stuck)).outcome, undefined);
});

test('the run stays locked while its incidents are resolved', async (t) => {
  const root = await reconcileFixture();
  const sha = await commitOn(root, 'feat/demo', 'a.txt', 'a\n', { create: true });
  const dir = await savedRun(root, 'demo', [sha]);
  await setPulls(root, [pull(10, 'feat/demo', [await pullCommit(root, sha)])]);
  const held = [];
  globalThis.onSpool = () => held.push(existsSync(join(dir, 'lock')));
  t.after(() => delete globalThis.onSpool);

  assert.equal((await only(root, { apply: true })).applied, true);
  assert.equal(held.at(-1), true);
  assert.equal(existsSync(join(dir, 'lock')), false);

  // Another reconcile writes without moving `updatedAt`; a stale read loses.
  const state = await readState(dir);
  assert.equal(await RunState.recordOutcome(dir, null, { ...state, outcome: undefined }), null);
  assert.ok((await readState(dir)).outcome);
});

test('a decision spool that cannot be written leaves the run to be retried', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root can write a read-only file');
  const root = await reconcileFixture();
  const sha = await commitOn(root, 'feat/demo', 'a.txt', 'a\n', { create: true });
  const dir = await savedRun(root, 'demo', [sha]);
  await setPulls(root, [pull(11, 'feat/demo', [await pullCommit(root, sha)])]);
  const spool = join(root, 'spool.jsonl');
  await writeFile(spool, `${JSON.stringify({ type: 'incident', key: 'k', repo: 'repo', run: 'demo' })}\n`);
  await chmod(spool, 0o444);
  t.after(() => chmod(spool, 0o644));

  const failed = await only(root, { apply: true });
  assert.equal(failed.applied, false);
  assert.match(failed.error, /^decision hook: /);
  assert.equal((await readState(dir)).outcome, undefined);

  await chmod(spool, 0o644);
  assert.equal((await only(root, { apply: true })).applied, true);
  assert.match(await readFile(spool, 'utf8'), /"type":"resolution"/);
});

test('one unreadable run does not stop the others', async () => {
  const root = await reconcileFixture();
  const sha = await commitOn(root, 'feat/a', 'a.txt', 'a\n', { create: true });
  const state = await savedRun(root, 'bad-state', [sha]);
  const manifest = await savedRun(root, 'bad-manifest', [sha]);
  await savedRun(root, 'good', [sha]);
  await mkdir(join(root, '.loop', 'runs', 'not-a-run'));
  await writeFile(join(state, 'state.json'), '{');
  await writeFile(join(manifest, 'manifest.json'), '{');
  await setPulls(root, [pull(1, 'feat/good', [{ sha }])]);

  const { runs } = await reconcile(root);
  assert.deepEqual(runs.map((run) => run.name).sort(), ['bad-manifest', 'bad-state', 'good']);
  for (const run of runs.filter((entry) => entry.name !== 'good')) assert.match(run.error, /Invalid JSON/);
  assert.equal(runs.find((run) => run.name === 'good').outcome.state, 'merged');
  assert.equal((await only(root, { names: ['good'] })).outcome.state, 'merged');
});

test('a review with no repair phase still hands its blockers to reconcile', () => {
  const blocking = [{ issue: 'x' }];
  const review = { verdict: { verdict: 'CHANGES_REQUESTED', blocking, sha: 'r' }, outputSha: 'r' };
  const state = { stalled: { reason: 'no repair phase configured' } };
  assert.deepEqual(outstandingFindings(state, { phases: [review] }), { findings: blocking, reviewedSha: 'r' });
  // The group's verdict decides, not one reviewer's recorded after it.
  const group = { ...review, reviewGroup: 'review', aggregate: true };
  const member = { reviewGroup: 'review', verdict: { verdict: 'APPROVED' }, outputSha: 'r' };
  assert.deepEqual(outstandingFindings(state, { phases: [group, member] })?.findings, blocking);
  assert.equal(outstandingFindings(state, { phases: [review, { verdict: { verdict: 'APPROVED' } }] }), null);
});

test('the CLI previews until --yes and shows the outcome in status', async () => {
  const root = await reconcileFixture();
  const sha = await commitOn(root, 'feat/demo', 'a.txt', 'a\n', { create: true });
  const dir = await savedRun(root, 'demo', [sha]);
  await setPulls(root, [pull(6, 'feat/demo', [await pullCommit(root, sha)])]);
  const lines = [];
  const output = { log: (line) => lines.push(line) };
  const run = (argv) => runOperationalCommand(parseLoopArgs(argv), { cwd: root, output });

  await run(['reconcile', 'demo']);
  await run(['reconcile', '--yes', '--dry-run']);
  assert.equal((await readState(dir)).outcome, undefined);
  assert.match(lines.join('\n'), /Preview only: rerun with --yes to record 1 outcome/);
  await run(['reconcile', '-y']);
  await run(['status', 'demo']);
  assert.match(lines.join('\n'), /outcome {2}: merged \(pull request #6 merged\)/);
  await assert.rejects(run(['reconcile', 'nope']), /was not found/);
  assert.throws(() => parseLoopArgs(['list', '--refresh']), /only valid with reconcile/);
  assert.throws(() => parseLoopArgs(['reconcile', '--abandon-after', 'soon']), /non-negative/);
});

test('matching and finding helpers', () => {
  const run = { list: [{ sha: 'a', key: '1\0one' }], finalSha: 'a' };
  assert.equal(matchCommits(run, { headRefOid: 'a' }, []).method, 'commit-sha');
  const reworded = { sha: 'b', authoredAt: new Date(1000).toISOString(), message: 'two' };
  assert.equal(matchCommits(run, { headRefOid: 'b' }, [reworded]).method, 'none');
  const wrapped = { sha: 'b', authoredAt: new Date(1000).toISOString(), message: 'one\n\nbody' };
  assert.equal(matchCommits(run, { headRefOid: 'b' }, [wrapped]).method, 'rebased-commits');

  assert.equal(diffTouches('@@ -10,2 +10,3 @@', 16), true);
  assert.equal(diffTouches('@@ -10,2 +10,3 @@', 17), false);
  assert.equal(diffTouches('@@ -40,0 +41 @@', 40), true);

  const blocking = [{ issue: 'x' }];
  const approved = { phases: [{ verdict: { verdict: 'APPROVED' }, outputSha: 'c' }] };
  const pendingRepairs = { review: { reviewedSha: 'a', verdict: { blocking } } };
  assert.equal(outstandingFindings({ pendingRepairs }, approved), null);
  assert.deepEqual(outstandingFindings({ unresolvedFindings: blocking }, approved), {
    findings: blocking,
    reviewedSha: 'c',
  });
});

test('the GitHub backend reads pull requests and their commits for reconcile', async () => {
  const calls = [];
  const listed = {
    url: 'https://github.com/o/r/pull/9',
    number: 9,
    state: 'MERGED',
    mergeCommit: { oid: 'm' },
  };
  const backend = githubBackend({
    cwd: '.',
    git: { remoteUrl: async () => 'git@github.com:o/r.git' },
    runner: async (command, args) => {
      calls.push(args.join(' '));
      if (args[1] === 'view') return { stdout: JSON.stringify(listed) };
      if (args[1] === 'list') return { stdout: JSON.stringify([listed, { ...listed, number: 10 }]) };
      return { stdout: JSON.stringify([[{ sha: 's', commit: { author: { date: 'd' }, message: 'msg' } }]]) };
    },
  });

  const byBranch = await backend.listRequests({ remote: 'origin', branch: 'feat/demo' });
  // A fork's pull request stays listed; only its commits can rule it out.
  const found = { url: listed.url, number: 9, state: 'MERGED', mergeCommitSha: 'm' };
  assert.deepEqual(byBranch, [found, { ...found, number: 10 }]);
  await backend.listRequests({ remote: 'origin', url: listed.url });
  assert.deepEqual(await backend.requestCommits(byBranch[0]), [{ sha: 's', authoredAt: 'd', message: 'msg' }]);
  assert.doesNotMatch(calls[0], /isCrossRepository/);
  assert.match(calls[0], /^pr list --head feat\/demo --state all .* --repo o\/r$/);
  assert.match(calls[1], /^pr view https:\/\/github\.com\/o\/r\/pull\/9 /);
  assert.match(calls[2], /repos\/o\/r\/pulls\/9\/commits/);
});

test('every stall keeps its reason in state and on the manifest entry', async (t) => {
  t.mock.method(console, 'log', () => {});
  const originalExitCode = process.exitCode;
  t.after(() => {
    process.exitCode = originalExitCode;
  });
  const saved = async (root) => {
    const dir = join(root, '.loop', 'runs', 'demo');
    const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
    return { state: await readState(dir), entry: manifest.phases.at(-1) };
  };
  const withAgent = (script) =>
    repoFixture({
      config: `export default {
        worktrees: false, phases: ['implement'], engines: { default: 'fake' },
        adapters: { fake: { command() {
          return { command: process.execPath, args: ['-e', ${JSON.stringify(script)}] };
        } } },
      };`,
    });
  const run = (root, extra = {}) => runLoop({ args: { cwd: root, task: 'x', name: 'demo', yes: true, ...extra } });

  // A crashed agent throws past every stall path.
  const crashed = await withAgent('require("node:fs").writeSync(2, "boom token=abc12345678\\n"); process.exitCode = 3');
  await assert.rejects(run(crashed.root));
  let { state, entry } = await saved(crashed.root);
  assert.equal(state.stalled.phase, 'implement');
  assert.match(state.stalled.reason, /exited 3: boom token=\[redacted\]/);
  assert.equal(entry.stallReason, state.stalled.reason);

  // An agent that commits nothing stalls on its postcondition.
  const idle = await withAgent('');
  const summary = await run(idle.root);
  ({ state, entry } = await saved(idle.root));
  assert.equal(entry.status, 'stalled');
  assert.equal(entry.stallReason, summary.stalled.reason);
  assert.equal(state.stalled.reason, summary.stalled.reason);

  // A resume means the run has not ended, so an earlier outcome is dropped.
  const dir = join(idle.root, '.loop', 'runs', 'demo');
  await RunState.recordOutcome(dir, { state: 'abandoned' }, state);
  await run(idle.root, { resume: true });
  assert.equal((await readState(dir)).outcome, undefined);
});
