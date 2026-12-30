import './fast-process-identity.mjs';
import { stubCommand } from './stub-command.mjs';
import { mkdtemp, readFile, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runLoop } from '../src/pipeline.mjs';
import { APPROVED } from '../src/verdict.mjs';
import { git, repoFixture, openFixtureState } from './loop-fixtures.mjs';

test('an approved run can resume PR description after a clean-tree stall', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['gate', 'review', 'pr-description'],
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
if (prompt.includes('documentation-as-built')) {
  writeFileSync('docs-as-built.md', '# as built\\n');
  execFileSync('git', ['add', 'docs-as-built.md']);
  execFileSync('git', ['commit', '-m', 'docs: reconcile fixture documentation']);
} else if (prompt.includes('Take on the role of a senior developer')) {
  writeFileSync(process.env.FIXTURE_VERDICT_PATH, JSON.stringify({ verdict: 'APPROVED', blocking: [], nits: [] }));
} else if (prompt.includes('Write ' + String.fromCharCode(96)) && prompt.includes('pr.md')) {
  const attempts = join(dirname(process.env.FIXTURE_PR_PATH), 'description-attempts');
  if (existsSync(attempts)) {
    writeFileSync(process.env.FIXTURE_PR_PATH, 'Title: Fixture description\\n\\nThe description is ready.\\n');
  } else {
    writeFileSync(attempts, '');
    writeFileSync(join(process.env.FIXTURE_WORKTREE, 'review-dirty.txt'), 'clean this before publishing\\n');
  }
} else {
  writeFileSync('implemented.txt', 'implemented\\n');
  execFileSync('git', ['add', 'implemented.txt']);
  execFileSync('git', ['commit', '-m', 'feat: implement fixture']);
}
`,
  );

  const originalPath = process.env.PATH;
  const originalVerdictPath = process.env.FIXTURE_VERDICT_PATH;
  const originalPrPath = process.env.FIXTURE_PR_PATH;
  const originalWorktree = process.env.FIXTURE_WORKTREE;
  const originalExitCode = process.exitCode;
  const original = console.log;
  console.log = () => {};
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  process.env.FIXTURE_VERDICT_PATH = join(root, '.loop/runs/ss-demo-feature/verdict-round-1.json');
  process.env.FIXTURE_PR_PATH = join(root, '.loop/runs/ss-demo-feature/pr.md');
  process.env.FIXTURE_WORKTREE = join(worktreeRoot, 'ss-demo-feature');
  let firstSummary;
  let resumedSummary;
  try {
    firstSummary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
    process.exitCode = originalExitCode;
    await unlink(join(firstSummary.worktree, 'review-dirty.txt'));
    resumedSummary = await runLoop({ args: { taskFile: workItem, cwd: root, resume: true, yes: true } });
  } finally {
    process.env.PATH = originalPath;
    if (originalVerdictPath === undefined) delete process.env.FIXTURE_VERDICT_PATH;
    else process.env.FIXTURE_VERDICT_PATH = originalVerdictPath;
    if (originalPrPath === undefined) delete process.env.FIXTURE_PR_PATH;
    else process.env.FIXTURE_PR_PATH = originalPrPath;
    if (originalWorktree === undefined) delete process.env.FIXTURE_WORKTREE;
    else process.env.FIXTURE_WORKTREE = originalWorktree;
    process.exitCode = originalExitCode;
    console.log = original;
  }

  assert.equal(firstSummary.stalled.phase, 'pr-description');
  assert.equal(resumedSummary.stalled, null);
  const manifest = JSON.parse(await readFile(join(resumedSummary.runDir, 'manifest.json'), 'utf8'));
  const reviews = manifest.phases.filter((entry) => entry.role === 'verdict');
  const approvedReview = reviews.findLast((entry) => entry.status === 'completed');
  const gitPhase = manifest.phases.at(-1);
  assert.ok(
    reviews.some((entry) => entry.status === 'skipped'),
    'resume should record skipped review bookkeeping',
  );
  assert.ok(approvedReview, 'the completed approval should remain discoverable');
  assert.equal(approvedReview.verdict.verdict, 'APPROVED');
  assert.equal(gitPhase.phase, 'pr-description');
  assert.equal(gitPhase.status, 'completed');
  assert.equal(gitPhase.inputSha, approvedReview.verdict.sha);
});

test('a missing or malformed PR description stalls and can resume', async () => {
  const useShell = process.platform !== 'win32';
  for (const mode of ['missing', 'malformed']) {
    const worktreeRoot = await mkdtemp(join(tmpdir(), `loop-pr-description-${mode}-trees-`));
    const { root, workItem } = await repoFixture({
      config: `export default {
  gate: [{ argv: ['git', 'status', '--porcelain'] }],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
  phases: ['gate', 'review', 'pr-description'],
};
`,
    });
    const binDir = await mkdtemp(join(tmpdir(), `loop-pr-description-${mode}-`));
    if (useShell) {
      await writeFile(
        join(binDir, 'claude'),
        `#!/bin/sh
if [ "\${1:-}" = "--version" ]; then
  printf 'fixture-claude 1.0.0\\n'
  exit 0
fi
prompt=$(cat)
case "$prompt" in
  *"Take on the role of a senior developer"*)
    printf '%s' '{"verdict":"APPROVED","blocking":[],"nits":[]}' > "$FIXTURE_VERDICT_PATH"
    ;;
  *"Write \\\`"*)
    case "$prompt" in
      *pr.md*)
        attempts="$FIXTURE_DESCRIPTION_ATTEMPTS"
        if [ -f "$attempts" ]; then
          attempt=$(( $(cat "$attempts") + 1 ))
        else
          attempt=1
        fi
        printf '%s\\n' "$attempt" > "$attempts"
        if [ "$attempt" -ge 2 ]; then
          printf 'Title: Resumed description\\n\\nThe description is valid.\\n' > "$FIXTURE_PR_PATH"
        elif [ "\${DESCRIPTION_MODE:-}" = "malformed" ]; then
          printf 'not a valid PR description\\n' > "$FIXTURE_PR_PATH"
        fi
        ;;
    esac
    ;;
esac
`,
        { mode: 0o755 },
      );
    } else {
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
  const attempts = process.env.FIXTURE_DESCRIPTION_ATTEMPTS;
  const attempt = existsSync(attempts) ? Number(readFileSync(attempts, 'utf8')) + 1 : 1;
  writeFileSync(attempts, String(attempt) + '\\n');
  if (attempt >= 2) {
    writeFileSync(process.env.FIXTURE_PR_PATH, 'Title: Resumed description\\n\\nThe description is valid.\\n');
  } else if (process.env.DESCRIPTION_MODE === 'malformed') {
    writeFileSync(process.env.FIXTURE_PR_PATH, 'not a valid PR description\\n');
  }
}
`,
      );
    }

    const originalPath = process.env.PATH;
    const originalMode = process.env.DESCRIPTION_MODE;
    const originalAttempts = process.env.FIXTURE_DESCRIPTION_ATTEMPTS;
    const originalVerdictPath = process.env.FIXTURE_VERDICT_PATH;
    const originalPrPath = process.env.FIXTURE_PR_PATH;
    const originalExitCode = process.exitCode;
    const original = console.log;
    console.log = () => {};
    process.env.PATH = `${binDir}${delimiter}${originalPath}`;
    process.env.DESCRIPTION_MODE = mode;
    process.env.FIXTURE_DESCRIPTION_ATTEMPTS = join(root, 'description-attempts');
    process.env.FIXTURE_VERDICT_PATH = join(root, '.loop/runs/ss-demo-feature/verdict-round-1.json');
    process.env.FIXTURE_PR_PATH = join(root, '.loop/runs/ss-demo-feature/pr.md');
    let firstSummary;
    let resumedSummary;
    try {
      firstSummary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
      const firstManifest = JSON.parse(await readFile(join(firstSummary.runDir, 'manifest.json'), 'utf8'));
      const firstDescription = firstManifest.phases.findLast((entry) => entry.phase === 'pr-description');
      assert.equal(firstDescription.status, 'stalled');
      resumedSummary = await runLoop({ args: { taskFile: workItem, cwd: root, resume: true, yes: true } });
    } finally {
      process.env.PATH = originalPath;
      if (originalMode === undefined) delete process.env.DESCRIPTION_MODE;
      else process.env.DESCRIPTION_MODE = originalMode;
      if (originalAttempts === undefined) delete process.env.FIXTURE_DESCRIPTION_ATTEMPTS;
      else process.env.FIXTURE_DESCRIPTION_ATTEMPTS = originalAttempts;
      if (originalVerdictPath === undefined) delete process.env.FIXTURE_VERDICT_PATH;
      else process.env.FIXTURE_VERDICT_PATH = originalVerdictPath;
      if (originalPrPath === undefined) delete process.env.FIXTURE_PR_PATH;
      else process.env.FIXTURE_PR_PATH = originalPrPath;
      process.exitCode = originalExitCode;
      console.log = original;
    }

    assert.equal(firstSummary.stalled.phase, 'pr-description');
    assert.match(firstSummary.stalled.reason, mode === 'missing' ? /file is missing/ : /must start/);
    assert.equal(resumedSummary.stalled, null);
    const manifest = JSON.parse(await readFile(join(resumedSummary.runDir, 'manifest.json'), 'utf8'));
    const description = manifest.phases.findLast((entry) => entry.phase === 'pr-description');
    assert.equal(description.status, 'completed');
    assert.equal(description.artifacts.includes('pr.md'), true);
  }
});

test('a review that advances HEAD is rejected before its verdict is approved', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['gate', 'review'],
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
  writeFileSync(join(process.env.FIXTURE_WORKTREE, 'review-mutation.txt'), 'mutated\\n');
  execFileSync('git', ['add', 'review-mutation.txt'], { cwd: process.env.FIXTURE_WORKTREE });
  execFileSync('git', ['commit', '-m', 'chore: mutate during review'], { cwd: process.env.FIXTURE_WORKTREE });
  writeFileSync(process.env.FIXTURE_VERDICT_PATH, JSON.stringify({ verdict: 'APPROVED', blocking: [], nits: [] }));
}
`,
  );

  const originalPath = process.env.PATH;
  const originalVerdictPath = process.env.FIXTURE_VERDICT_PATH;
  const originalWorktree = process.env.FIXTURE_WORKTREE;
  const originalExitCode = process.exitCode;
  const original = console.log;
  console.log = () => {};
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  process.env.FIXTURE_VERDICT_PATH = join(root, '.loop/runs/ss-demo-feature/verdict-round-1.json');
  process.env.FIXTURE_WORKTREE = join(worktreeRoot, 'ss-demo-feature');
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    process.env.PATH = originalPath;
    if (originalVerdictPath === undefined) delete process.env.FIXTURE_VERDICT_PATH;
    else process.env.FIXTURE_VERDICT_PATH = originalVerdictPath;
    if (originalWorktree === undefined) delete process.env.FIXTURE_WORKTREE;
    else process.env.FIXTURE_WORKTREE = originalWorktree;
    process.exitCode = originalExitCode;
    console.log = original;
  }

  assert.equal(summary.stalled.phase, 'review');
  assert.match(summary.stalled.reason, /review phase advanced HEAD/);
  assert.match(summary.stalled.reason, /changed repository refs: refs\/heads\/feat\/ss-demo-feature/);
  const manifest = JSON.parse(await readFile(join(summary.runDir, 'manifest.json'), 'utf8'));
  assert.deepEqual(
    manifest.phases.map((entry) => entry.phase),
    ['gate', 'review'],
  );
  const gate = manifest.phases.find((entry) => entry.phase === 'gate');
  const review = manifest.phases.find((entry) => entry.phase === 'review');
  assert.equal(gate.outputSha, review.inputSha);
  assert.notEqual(review.inputSha, review.outputSha);
  assert.equal(review.status, 'stalled');
  assert.equal(review.verdict, undefined);
});

test('a reviewer mutation forces the completed gate to run again before resume approval', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['gate', 'review'],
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
  if (!existsSync(join(process.env.FIXTURE_WORKTREE, 'review-mutation.txt'))) {
    writeFileSync(join(process.env.FIXTURE_WORKTREE, 'review-mutation.txt'), 'mutated\\n');
    execFileSync('git', ['add', 'review-mutation.txt'], { cwd: process.env.FIXTURE_WORKTREE });
    execFileSync('git', ['commit', '-m', 'chore: mutate during review'], { cwd: process.env.FIXTURE_WORKTREE });
  }
  writeFileSync(process.env.FIXTURE_VERDICT_PATH, JSON.stringify({ verdict: 'APPROVED', blocking: [], nits: [] }));
}
`,
  );

  const originalPath = process.env.PATH;
  const originalVerdictPath = process.env.FIXTURE_VERDICT_PATH;
  const originalWorktree = process.env.FIXTURE_WORKTREE;
  const originalExitCode = process.exitCode;
  const original = console.log;
  console.log = () => {};
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  process.env.FIXTURE_VERDICT_PATH = join(root, '.loop/runs/ss-demo-feature/verdict-round-1.json');
  process.env.FIXTURE_WORKTREE = join(worktreeRoot, 'ss-demo-feature');
  let firstSummary;
  let resumedSummary;
  try {
    firstSummary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
    resumedSummary = await runLoop({ args: { taskFile: workItem, cwd: root, resume: true, yes: true } });
  } finally {
    process.env.PATH = originalPath;
    if (originalVerdictPath === undefined) delete process.env.FIXTURE_VERDICT_PATH;
    else process.env.FIXTURE_VERDICT_PATH = originalVerdictPath;
    if (originalWorktree === undefined) delete process.env.FIXTURE_WORKTREE;
    else process.env.FIXTURE_WORKTREE = originalWorktree;
    process.exitCode = originalExitCode;
    console.log = original;
  }

  assert.equal(firstSummary.stalled.phase, 'review');
  assert.equal(resumedSummary.stalled, null);
  const manifest = JSON.parse(await readFile(join(resumedSummary.runDir, 'manifest.json'), 'utf8'));
  const gates = manifest.phases.filter((entry) => entry.phase === 'gate');
  const reviews = manifest.phases.filter((entry) => entry.phase === 'review');
  assert.equal(gates.length, 2, 'resume must rerun the completed gate');
  assert.equal(gates.at(-1).status, 'completed');
  assert.equal(gates.at(-1).outputSha, reviews.at(-1).verdict.sha);
  assert.equal(reviews.at(-1).status, 'completed');
  assert.equal(reviews.at(-1).verdict.verdict, 'APPROVED');
});

test('setup runs in a new worktree before the first phase', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  setup: [${JSON.stringify({ argv: [process.execPath, '-e', `require('node:fs').writeFileSync('setup-marker', 'setup\\n')`] })}],
  gate: [${JSON.stringify({ argv: [process.execPath, '-e', `require('node:fs').existsSync('setup-marker') || process.exit(1)`] })}],
  phases: ['gate'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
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
  assert.equal(await readFile(join(summary.worktree, 'setup-marker'), 'utf8'), 'setup\n');
});

test('setup runs in a fresh worktree for an existing branch', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  setup: [${JSON.stringify({ argv: [process.execPath, '-e', `require('node:fs').writeFileSync('setup-marker', 'setup\\n')`] })}],
  gate: [${JSON.stringify({ argv: [process.execPath, '-e', `require('node:fs').existsSync('setup-marker') || process.exit(1)`] })}],
  phases: ['gate'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  await git(root, 'branch', 'feat/ss-demo-feature');

  const original = console.log;
  console.log = () => {};
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    console.log = original;
  }

  assert.equal(summary.stalled, null);
  assert.equal(await readFile(join(summary.worktree, 'setup-marker'), 'utf8'), 'setup\n');
});

test('a failing setup command aborts before any phase runs', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  setup: [{ argv: ['node', '-e', 'process.exit(1)'] }],
  gate: ['echo should-not-run'],
  phases: ['gate'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });

  await assert.rejects(
    runLoop({ args: { taskFile: workItem, cwd: root, yes: true } }),
    /Worktree setup failed for `node -e process\.exit\(1\)`/,
  );
  await assert.rejects(readFile(join(root, '.loop/runs/ss-demo-feature/gate.log')), { code: 'ENOENT' });
});

test('setup is skipped when resuming a reused worktree', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  setup: [${JSON.stringify({ argv: [process.execPath, '-e', `require('node:fs').appendFileSync('setup-count', 'setup\\n')`] })}],
  gate: [${JSON.stringify({ argv: [process.execPath, '-e', `if (require('node:fs').readFileSync('setup-count', 'utf8') !== 'setup\\n') process.exit(1)`] })}],
  phases: ['gate'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const original = console.log;
  console.log = () => {};
  try {
    await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
    await runLoop({ args: { taskFile: workItem, cwd: root, resume: true, yes: true } });
  } finally {
    console.log = original;
  }

  assert.equal(await readFile(join(worktreeRoot, 'ss-demo-feature/setup-count'), 'utf8'), 'setup\n');
  const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  assert.equal(state.data.worktreeCreated, true);
});

test('setup is skipped during a dry run', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  setup: [${JSON.stringify({ argv: [process.execPath, '-e', `require('node:fs').writeFileSync('setup-marker', 'setup\\n')`] })}],
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['gate'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const original = console.log;
  console.log = () => {};
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, dryRun: true, yes: true } });
  } finally {
    console.log = original;
  }

  assert.equal(summary.stalled, null);
  await assert.rejects(readFile(join(summary.worktree, 'setup-marker')), { code: 'ENOENT' });
});

test('an implement phase with no commit stalls and points to its log', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['implement'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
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
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    process.env.PATH = originalPath;
    process.exitCode = originalExitCode;
    console.log = original;
  }

  assert.equal(summary.stalled.phase, 'implement');
  assert.match(summary.stalled.reason, /implement produced no commit/);
  assert.match(summary.stalled.reason, /implement\.log/);
  const state = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  assert.equal(state.isComplete('implement'), false);
  assert.equal(state.manifest.entries.at(-1).status, 'stalled');
});

test('a phase with only head-advanced stalls without a commit', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: [{ name: 'commit-only', kind: 'agent', prompt: 'implement', postconditions: ['head-advanced'] }],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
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
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    process.env.PATH = originalPath;
    process.exitCode = originalExitCode;
    console.log = original;
  }

  assert.equal(summary.stalled.phase, 'commit-only');
  assert.match(summary.stalled.reason, /commit-only produced no commit/);
});

test('resume recognizes a manual commit from the stalled phase baseline', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const attemptsPath = join(await mkdtemp(join(tmpdir(), 'loop-attempts-')), 'count');
  const { root, workItem } = await repoFixture({
    config: `export default {
  adapters: {
    recorder: {
      command: () => ({ command: process.execPath, args: ['-e', ${JSON.stringify(`require('node:fs').appendFileSync(${JSON.stringify(attemptsPath)}, 'x')`)}] }),
    },
  },
  engines: { default: 'recorder' },
  phases: [{ name: 'implement', kind: 'agent', prompt: 'implement', postconditions: ['clean-tree', 'head-advanced'] }],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const original = console.log;
  const originalExitCode = process.exitCode;
  console.log = () => {};
  let firstSummary;
  try {
    firstSummary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    console.log = original;
    process.exitCode = originalExitCode;
  }

  assert.equal(firstSummary.stalled.phase, 'implement');
  const firstState = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  const baseline = firstState.data.phaseBaselines.implement;
  assert.match(baseline, /^[0-9a-f]{40}$/);

  await writeFile(join(firstSummary.worktree, 'manual-fix.txt'), 'fixed\n');
  await git(firstSummary.worktree, 'add', 'manual-fix.txt');
  await git(firstSummary.worktree, 'commit', '-m', 'fix: manual implementation');

  const resumedSummary = await runLoop({ args: { taskFile: workItem, cwd: root, resume: true, yes: true } });
  assert.equal(resumedSummary.stalled, null);
  assert.deepEqual(
    resumedSummary.phases.map((phase) => phase.name),
    ['implement'],
  );
  assert.equal(await readFile(attemptsPath, 'utf8'), 'x', 'resume must not invoke the agent again');

  const resumedState = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  assert.equal(resumedState.data.phaseBaselines.implement, baseline);
  assert.equal(resumedState.isComplete('implement'), true);
  const implementationEntries = resumedState.manifest.entries.filter((entry) => entry.phase === 'implement');
  assert.equal(implementationEntries.at(-1).status, 'completed');
  assert.equal(implementationEntries.at(-1).inputSha, baseline);
  assert.notEqual(implementationEntries.at(-1).outputSha, baseline);

  const secondResume = await runLoop({ args: { taskFile: workItem, cwd: root, resume: true, yes: true } });
  assert.equal(secondResume.stalled, null);
  const finalState = await openFixtureState(join(root, '.loop/runs'), 'ss-demo-feature', {});
  assert.equal(finalState.data.phaseBaselines.implement, baseline);
  assert.equal(await readFile(attemptsPath, 'utf8'), 'x');
});

test('an implement phase that leaves edits uncommitted stalls', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['implement'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  await stubCommand(
    binDir,
    'claude',
    "import { writeFileSync } from 'node:fs';\nwriteFileSync('changed.txt', 'changed\\n');\n",
  );
  const originalPath = process.env.PATH;
  const original = console.log;
  const originalExitCode = process.exitCode;
  console.log = () => {};
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    process.env.PATH = originalPath;
    console.log = original;
    process.exitCode = originalExitCode;
  }

  assert.equal(summary.stalled.phase, 'implement');
  assert.match(summary.stalled.reason, /left uncommitted changes/);
});

test('resume with a note re-drives only the stalled phase and records it in the prompt hash', async () => {
  const promptCapture = join(await mkdtemp(join(tmpdir(), 'loop-prompts-')), 'prompts.txt');
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const agentScript = `
const fs = require('node:fs');
const git = (...args) => require('node:child_process').execFileSync('git', args);
const prompt = process.argv[1];
fs.appendFileSync(${JSON.stringify(promptCapture)}, prompt + '\\n---\\n');
if (!fs.existsSync('changed.txt')) fs.writeFileSync('changed.txt', 'changed\\n');
if (prompt.includes('commit and stop')) {
  git('add', 'changed.txt');
  git('commit', '-m', 'fix: finish implementation');
}
`;
  const { root, workItem } = await repoFixture({
    config: `export default {
  adapters: { mytool: { command({ prompt }) { return { command: process.execPath, args: ['-e', ${JSON.stringify(agentScript)}, prompt] }; } } },
  engines: { default: 'mytool' },
  phases: ['implement', 'docs'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const original = console.log;
  const originalExitCode = process.exitCode;
  console.log = () => {};
  let initial;
  let resumed;
  try {
    initial = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
    resumed = await runLoop({
      args: { taskFile: workItem, cwd: root, resume: true, note: 'commit and stop', yes: true },
    });
  } finally {
    console.log = original;
    process.exitCode = originalExitCode;
  }
  assert.match(initial.stalled.reason, /left uncommitted changes/);
  assert.equal(resumed.stalled, null);
  const prompts = (await readFile(promptCapture, 'utf8')).split('---\n').filter(Boolean);
  const notedPrompt = prompts.find((prompt) => prompt.includes('## Operator note (read this first)'));
  assert.ok(notedPrompt);
  assert.match(notedPrompt, /commit and stop/);
  assert.equal(prompts.filter((prompt) => prompt.includes('## Operator note (read this first)')).length, 1);
  const manifest = JSON.parse(await readFile(join(resumed.runDir, 'manifest.json'), 'utf8'));
  const initialEntry = manifest.phases.find((entry) => entry.phase === 'implement');
  const notedEntry = manifest.phases.findLast((entry) => entry.phase === 'implement');
  assert.notEqual(notedEntry.promptHash, initialEntry.promptHash, 'the note changes the recorded prompt hash');
});

test('operator notes prefer --note over --note-file and reject blank input', async () => {
  const { root, workItem } = await repoFixture({ phases: ['implement'] });
  await writeFile(join(root, 'operator-note.md'), 'from file');
  const original = console.log;
  const lines = [];
  console.log = (line) => lines.push(String(line));
  try {
    await runLoop({
      args: { taskFile: workItem, cwd: root, dryRun: true, yes: true, note: 'from flag', noteFile: 'operator-note.md' },
    });
  } finally {
    console.log = original;
  }
  assert.match(lines.join('\n'), /from flag/);
  assert.doesNotMatch(lines.join('\n'), /from file/);
  await assert.rejects(
    runLoop({ args: { taskFile: workItem, cwd: root, dryRun: true, yes: true, note: '   ' } }),
    /non-whitespace text/,
  );
});

test('--from with a note re-runs an already completed phase', async () => {
  const promptCapture = join(await mkdtemp(join(tmpdir(), 'loop-prompts-')), 'from-prompts.txt');
  const agentScript = `
require('node:fs').appendFileSync(${JSON.stringify(promptCapture)}, process.argv[1] + '\\n---\\n');
`;
  const { root, workItem } = await repoFixture({
    config: `export default {
  adapters: { mytool: { command({ prompt }) { return { command: process.execPath, args: ['-e', ${JSON.stringify(agentScript)}, prompt] }; } } },
  engines: { default: 'mytool' },
  phases: ['docs'],
  worktrees: false,
};
`,
  });
  const original = console.log;
  console.log = () => {};
  try {
    await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
    await runLoop({
      args: { taskFile: workItem, cwd: root, resume: true, from: 'docs', note: 'run docs again', yes: true },
    });
  } finally {
    console.log = original;
  }
  const prompts = await readFile(promptCapture, 'utf8');
  assert.equal((prompts.match(/## Operator note \(read this first\)/g) ?? []).length, 1);
  const state = JSON.parse(await readFile(join(root, '.loop/runs/ss-demo-feature/state.json'), 'utf8'));
  assert.equal(state.completed.includes('docs'), true);
});

test('an implement phase that only prints text stalls', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['implement'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  await stubCommand(binDir, 'claude', "if (process.argv[2] !== '--version') console.log('could not complete');");
  const originalPath = process.env.PATH;
  const originalExitCode = process.exitCode;
  const original = console.log;
  console.log = () => {};
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    process.env.PATH = originalPath;
    process.exitCode = originalExitCode;
    console.log = original;
  }

  assert.equal(summary.stalled.phase, 'implement');
  assert.match(summary.stalled.reason, /implement produced no commit/);
});
