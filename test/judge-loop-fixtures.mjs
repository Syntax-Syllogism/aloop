import { stubCommand } from './stub-command.mjs';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export async function git(cwd, ...args) {
  return (await exec('git', args, { cwd })).stdout.trim();
}

export async function judgeFixture({
  judge = 'repeat',
  onRepeat = 'stall',
  maxRounds = 2,
  timeoutMs = 1_000,
  laterBlockers = null,
  nextPhase = false,
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'loop-judge-'));
  await git(root, 'init', '--initial-branch=master');
  await git(root, 'config', 'user.email', 'loop@example.com');
  await git(root, 'config', 'user.name', 'Loop Test');
  await writeFile(join(root, 'README.md'), '# fixture\n');
  await writeFile(join(root, '.gitignore'), '.loop/\n');
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', 'chore: init');
  const taskFile = join(root, 'task.md');
  await writeFile(taskFile, '# Task\n');
  await git(root, 'add', 'task.md');
  await git(root, 'commit', '-m', 'chore: add task');
  const bin = await mkdtemp(join(tmpdir(), 'loop-judge-bin-'));
  const judgePath = join(bin, 'judge.mjs');
  await writeFile(
    judgePath,
    judge === 'failure'
      ? "process.stderr.write('unavailable'); process.exit(1);\n"
      : `import { readFileSync } from 'node:fs';
const request = JSON.parse(readFileSync(0, 'utf8'));
const matches = ${JSON.stringify(judge)} === 'partial'
  ? [{ current: 0, previous: 0 }]
  : request.current.map((_, current) => ({ current, previous: 0 }));
process.stdout.write(JSON.stringify({ matches }));
`,
  );
  await stubCommand(
    bin,
    'claude',
    `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
if (process.argv[2] === '--version') process.exit(0);
const prompt = readFileSync(0, 'utf8');
if (prompt.includes('Machine-readable verdict')) {
  const blocking = prompt.includes('round 1 of')
    ? [{ file: 'src/a.mjs', line: 1, issue: 'missing authorization' }]
    : ${JSON.stringify(
      laterBlockers ?? [
        { file: 'src/a.mjs', line: 2, issue: 'authorization remains missing' },
        ...(judge === 'partial' ? [{ file: 'src/b.mjs', line: 1, issue: 'new validation issue' }] : []),
      ],
    )};
  writeFileSync(prompt.slice(prompt.indexOf('write this JSON to')).split(String.fromCharCode(96))[1], JSON.stringify({ verdict: 'CHANGES_REQUESTED', blocking }));
} else {
  const response = prompt.slice(prompt.indexOf('Write any rebuttal to')).split(String.fromCharCode(96))[1];
  writeFileSync(response, 'The finding is disputed.\\n');
}
`,
  );
  await writeFile(
    join(root, 'loop.config.mjs'),
    `export default {
  worktrees: false,
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  phases: ['gate', 'review', 'address'${nextPhase ? ", { name: 'finish', kind: 'gate', commands: [{ argv: ['node', '-e', 'process.exit(0)'] }] }" : ''}],
  maxRounds: ${maxRounds},
  judge: {
    kind: 'command',
    judge: ${
      judge === 'failure'
        ? "async () => { throw new Error('unavailable'); }"
        : judge === 'timeout'
          ? '() => new Promise(() => {})'
          : `async (request) => ({ matches: ${JSON.stringify(judge)} === 'partial'
      ? [{ current: 0, previous: 0 }]
      : request.current.map((_, current) => ({ current, previous: 0 })) })`
    },
    onRepeat: ${JSON.stringify(onRepeat)},
    timeoutMs: ${timeoutMs},
  },
};\n`,
  );
  await git(root, 'add', 'loop.config.mjs');
  await git(root, 'commit', '-m', 'chore: configure loop');
  return { root, taskFile, bin };
}

export async function withFixturePath(bin, operation, lines = []) {
  const previousPath = process.env.PATH;
  const previousLog = console.log;
  const previousExitCode = process.exitCode;
  process.env.PATH = `${bin}${delimiter}${previousPath}`;
  console.log = (message) => lines.push(String(message));
  try {
    return await operation();
  } finally {
    console.log = previousLog;
    process.env.PATH = previousPath;
    process.exitCode = previousExitCode;
  }
}

export async function manifestFor(summary) {
  return JSON.parse(await readFile(join(summary.runDir, 'manifest.json'), 'utf8'));
}
