import { stubCommand } from './stub-command.mjs';
import { execFile } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

// One identical stub per fixture. It reads the fixture's judge behavior from a
// marker under the run root, so fixtures that share a PATH cannot shadow each
// other's stub.
const CLAUDE_STUB = `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
if (process.argv[2] === '--version') process.exit(0);
function judgeStubConfig() {
  const candidates = [process.cwd()];
  for (let index = 2; index < process.argv.length; index++) {
    if (process.argv[index - 1] === '--add-dir') candidates.push(process.argv[index]);
  }
  for (const start of candidates) {
    for (let dir = start; ; dir = dirname(dir)) {
      const marker = join(dir, '.loop', 'judge-stub.json');
      if (existsSync(marker)) return JSON.parse(readFileSync(marker, 'utf8'));
      if (dirname(dir) === dir) break;
    }
  }
  throw new Error('judge fixture marker not found');
}
const fixture = judgeStubConfig();
const prompt = readFileSync(0, 'utf8');
if (prompt.includes('Machine-readable verdict')) {
  const blocking = prompt.includes('round 1 of')
    ? [{ file: 'src/a.mjs', line: 1, issue: 'missing authorization' }]
    : (fixture.laterBlockers ?? [
        { file: 'src/a.mjs', line: 2, issue: 'authorization remains missing' },
        ...(fixture.judge === 'partial' ? [{ file: 'src/b.mjs', line: 1, issue: 'new validation issue' }] : []),
      ]);
  writeFileSync(prompt.slice(prompt.indexOf('write this JSON to')).split(String.fromCharCode(96))[1], JSON.stringify({ verdict: 'CHANGES_REQUESTED', blocking }));
} else {
  const response = prompt.slice(prompt.indexOf('Write any rebuttal to')).split(String.fromCharCode(96))[1];
  writeFileSync(response, 'The finding is disputed.\\n');
}
`;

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
  const judgeMatches =
    judge === 'partial'
      ? '[{ current: 0, previous: 0 }]'
      : judge === 'none'
        ? '[]'
        : judge === 'probability'
          ? 'request.current.map((_, current) => ({ current, previous: 0, probability: 0.75 }))'
          : 'request.current.map((_, current) => ({ current, previous: 0 }))';
  await stubCommand(bin, 'claude', CLAUDE_STUB);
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
          : `async (request) => ({ matches: ${judgeMatches} })`
    },
    onRepeat: ${JSON.stringify(onRepeat)},
    timeoutMs: ${timeoutMs},
  },
};\n`,
  );
  await git(root, 'add', 'loop.config.mjs');
  await git(root, 'commit', '-m', 'chore: configure loop');
  // Ignored by the fixture's `.gitignore`, so the stub behavior never shows up
  // as an untracked change in the worktree.
  await mkdir(join(root, '.loop'), { recursive: true });
  await writeFile(join(root, '.loop', 'judge-stub.json'), JSON.stringify({ judge, laterBlockers }));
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

// Put several fixture bins on PATH at once so independent runs can execute
// concurrently. Each `claude` stub is identical and locates its own fixture
// through the run root, so PATH ordering cannot change a run's behavior.
export async function withFixturePaths(bins, operation) {
  const previousPath = process.env.PATH;
  const previousExitCode = process.exitCode;
  process.env.PATH = `${bins.join(delimiter)}${delimiter}${previousPath}`;
  try {
    return await operation();
  } finally {
    process.env.PATH = previousPath;
    process.exitCode = previousExitCode;
  }
}

// Capture `log()` output for one concurrent run without touching the process
// global that decides whether the TUI is active. `log()` falls back to
// `console.log`, so an async-local store lets each concurrent run keep its own
// lines while runs outside a capture still print normally.
const captureStore = new AsyncLocalStorage();
let originalConsoleLog = null;

function installConsoleCapture() {
  if (originalConsoleLog) return;
  originalConsoleLog = console.log;
  console.log = (message) => {
    const lines = captureStore.getStore();
    if (lines) lines.push(String(message));
    else originalConsoleLog.call(console, message);
  };
}

export function captureLines(lines, operation) {
  installConsoleCapture();
  return captureStore.run(lines, operation);
}

export async function manifestFor(summary) {
  return JSON.parse(await readFile(join(summary.runDir, 'manifest.json'), 'utf8'));
}
