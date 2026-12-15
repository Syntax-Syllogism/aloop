import { rmSync } from 'node:fs';
import { appendFile, cp, mkdtemp, mkdir, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { RunState } from '../src/state.mjs';

const exec = promisify(execFile);

export async function git(cwd, ...args) {
  return (await exec('git', args, { cwd })).stdout.trim();
}

// Every fixture starts from the same one-commit repository, and each Git
// process costs tens of milliseconds on Windows. Build that repository once per
// test file and copy it, instead of running init, add and commit per fixture.
let seededRepos;

async function seedRepos() {
  seededRepos ??= (async () => {
    const seed = await realpath(await mkdtemp(join(tmpdir(), 'loop-seed-')));
    process.once('exit', () => rmSync(seed, { recursive: true, force: true, maxRetries: 3 }));
    const repo = join(seed, 'repo');
    await mkdir(repo);
    await git(repo, 'init', '--initial-branch=master');
    await appendFile(join(repo, '.git', 'config'), '\n[user]\n\temail = loop@example.com\n\tname = Loop Test\n');
    await writeFile(join(repo, 'README.md'), '# fixture\n');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-m', 'chore: init');
    const wiki = join(seed, 'wiki');
    await mkdir(wiki);
    await git(wiki, 'init', '--initial-branch=master');
    return { repo, wiki };
  })();
  return seededRepos;
}

export async function repoFixture({ config = null, phases = null } = {}) {
  const seeds = await seedRepos();
  // Canonical temp paths: aloop reports git's real paths, and Windows runners
  // can hand out TEMP as an 8.3 short name.
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'loop-fixture-')));
  const root = join(parent, 'repo');
  await cp(seeds.repo, root, { recursive: true });

  const worktreeRoot = await realpath(await mkdtemp(join(tmpdir(), 'loop-trees-')));
  const body =
    config ??
    `export default {
  gate: ['git --version'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
  ${phases ? `phases: ${JSON.stringify(phases)},` : ''}
};
`;
  await writeFile(join(root, 'loop.config.mjs'), body);
  await writeFile(join(root, '.git', 'info', 'exclude'), '/.loop/runs/\n/loop.config.mjs\n');

  const wiki = await realpath(await mkdtemp(join(tmpdir(), 'loop-wiki-')));
  await cp(join(seeds.wiki, '.git'), join(wiki, '.git'), { recursive: true });
  const workItem = join(wiki, 'ss-demo-feature.md');
  await writeFile(workItem, '---\nstatus: TODO\n---\n\n# Demo\n\n## Implementation Notes\n\nDo the thing.\n');

  return { root, workItem, worktreeRoot };
}

export async function openFixtureState(runs, slug, seed, options = {}) {
  return RunState.open(runs, slug, seed, { resume: true, ...options, lock: false });
}

export async function createBranchWithCommit(root, branch, file, contents) {
  await git(root, 'checkout', '-b', branch);
  await writeFile(join(root, file), contents);
  await git(root, 'add', file);
  await git(root, 'commit', '-m', `feat: ${branch} work`);
  await git(root, 'checkout', 'master');
}

export async function captureTerminal(run) {
  const originalLog = console.log;
  const originalWrite = process.stdout.write;
  const originalExitCode = process.exitCode;
  const chunks = [];
  console.log = (message = '') => chunks.push(`${message}\n`);
  // Only capture text; the test runner's own binary traffic passes through.
  process.stdout.write = /** @type {any} */ (
    (chunk, ...rest) => {
      if (typeof chunk === 'string') {
        chunks.push(chunk);
        return true;
      }
      return originalWrite.call(process.stdout, chunk, ...rest);
    }
  );
  try {
    const summary = await run();
    return { summary, text: chunks.join('') };
  } finally {
    console.log = originalLog;
    process.stdout.write = originalWrite;
    process.exitCode = originalExitCode;
  }
}
