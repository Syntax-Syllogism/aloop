import './fast-process-identity.mjs';
import { stubCommand } from './stub-command.mjs';
import { mkdir, mkdtemp, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runOperationalCommand as runCliOperationalCommand } from '../bin/loop.mjs';
import { loadConfig, normalizePhases } from '../src/config.mjs';
import { agentForPhase } from '../src/adapters.mjs';
import { GitFacade } from '../src/git.mjs';
import { aggregateVerdicts, parseVerdict, APPROVED } from '../src/verdict.mjs';
import { runLoop } from '../src/pipeline.mjs';
import { phaseIsSkippable, publishingAttestation } from '../src/policy.mjs';
import { assessReviewRisk, normalizeReviewRouting } from '../src/review-routing.mjs';
import { formatPhase, withProgressOutput } from '../src/reporter.mjs';
import { watchRuns } from '../src/run-read.mjs';
import { formatUsageLimitStatus } from '../src/network.mjs';
import { createBranchWithCommit, git, repoFixture } from './loop-fixtures.mjs';

test('policy allows skipping only optional non-gate, non-verdict phases', () => {
  assert.equal(phaseIsSkippable({ optional: true, kind: 'agent' }), true);
  assert.equal(phaseIsSkippable({ optional: false, kind: 'agent' }), false);
  assert.equal(phaseIsSkippable({ optional: true, kind: 'gate' }), false);
  assert.equal(phaseIsSkippable({ optional: true, kind: 'agent', verdict: true }), false);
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
  const manifest = JSON.parse(await readFile(join(root, '.loop', 'runs', 'ss-demo-feature', 'manifest.json'), 'utf8'));
  const hit = manifest.phases.at(-1).failure.usageLimit;
  assert.deepEqual([hit.kind, hit.resetsAt, hit.at], ['quota', '6:25 PM', saved.usageLimit.at]);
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

test('usage limit status formats an unavailable engine with its reset time', () => {
  const at = new Date(2026, 0, 1, 9, 5).getTime();
  assert.equal(
    formatUsageLimitStatus({
      source: 'opencode',
      kind: 'unavailable',
      at,
      phase: 'review',
      resetsAt: '6:25 PM',
      detail: 'Free models unavailable',
    }),
    'opencode unavailable at 09:05 in review, resets at 6:25 PM (Free models unavailable)',
  );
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
