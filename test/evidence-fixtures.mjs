import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { GitFacade } from '../src/git.mjs';
import { runLoop } from '../src/pipeline.mjs';

export const approvedSha = 'a'.repeat(40);
export const currentSha = 'b'.repeat(40);
export const scenarios = {
  smoke: { description: 'Exercise core behavior', command: { argv: ['node', 'smoke.mjs'] } },
};

export async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'aloop-evidence-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const provider = `
import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
const { ALOOP_EVIDENCE_SCENARIO: scenario, ALOOP_EVIDENCE_OUT: out, ALOOP_APPROVED_SHA: commit,
  ALOOP_RUN_DIR: run, ALOOP_WORKTREE: worktree, ALOOP_TASK_FILE: task, ALOOP_EVIDENCE_ORG: org } = process.env;
const [mode] = process.argv.slice(2);
const git = async (...args) => (await promisify(execFile)('git', args)).stdout.trim();
if (await git('rev-parse', 'HEAD') !== commit || await git('status', '--porcelain') ||
    process.cwd() !== worktree || !run || !task || !org?.endsWith('/test-evidence')) throw Error('bad evidence environment');
if (mode === 'missing') process.exit(0);
if (mode === 'outside') writeFileSync('app.txt', 'provider should never change this file');
const outcome = mode === 'failed' ? 'failed' : 'passed';
const time = new Date().toISOString();
for (const suffix of mode === 'multiple' ? ['', '-additional'] : ['']) {
  const dir = join(out, scenario + suffix);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'summary.json'), JSON.stringify({
    scenario, startedAt: time, finishedAt: time, commit, dirty: false, outcome, checks: [],
  }));
  writeFileSync(join(dir, 'artifact.bin'), Buffer.from([0, 255, 0, 128]));
  if (mode === 'encoded') {
    writeFileSync(join(dir, 'utf8.txt'), ('é€'.repeat(61) + '\\n').repeat(3000));
    writeFileSync(join(dir, 'legacy.txt'), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
  }
}
if (mode === 'failed') process.exitCode = 1;
`;
function agentSh(runDir, selectionAttempts, plan) {
  const q = (s) => `'${s.replace(/'/g, "'\\''")}'`;
  return [
    '#!/bin/sh',
    'set -eu',
    'kind=$1',
    'permissions=${2:-}',
    `run=${q(runDir)}`,
    `selectionAttempts=${q(selectionAttempts)}`,
    `plan=${q(plan)}`,
    'prompt=$(cat)',
    'if [ "$kind" = "review" ]; then',
    '  printf \'{"verdict":"APPROVED"}\' > "$run/verdict-round-1.json"',
    'elif [ "$kind" = "selection" ]; then',
    '  if [ "$permissions" != "read-only" ]; then echo "selection prompt or permissions missing" >&2; exit 1; fi',
    '  case "$prompt" in *"Run relevant smoke scenarios."*) ;; *) echo "selection prompt or permissions missing" >&2; exit 1;; esac',
    '  case "$prompt" in *"Exercise smoke"*) ;; *) echo "selection prompt or permissions missing" >&2; exit 1;; esac',
    '  printf \'selection\\n\' >> "$selectionAttempts"',
    '  if [ "$plan" = "agent-failure" ]; then exit 1; fi',
    '  if [ "$plan" = "malformed" ]; then printf \'bad JSON\' > "$run/evidence-plan.json"',
    '  elif [ "$plan" = "empty" ]; then',
    '    printf \'{"selected":[],"skipped":[{"name":"smoke","reason":"Docs only"},{"name":"upgrade","reason":"Docs only"}],"reason":"Docs only"}\' > "$run/evidence-plan.json"',
    '  elif [ "$plan" = "incomplete" ]; then',
    '    printf \'{"selected":[{"name":"smoke","reason":"Task requests smoke coverage"}],"skipped":[]}\' > "$run/evidence-plan.json"',
    '  else',
    '    printf \'{"selected":[{"name":"smoke","reason":"Task requests smoke coverage"},{"name":"upgrade","reason":"Task requests smoke coverage"}],"skipped":[]}\' > "$run/evidence-plan.json"',
    '  fi',
    'else',
    '  printf \'Title: Evidence fixture\\n\\nFixture description.\\n\' > "$run/pr.md"',
    'fi',
    '',
  ].join('\n');
}

function providerSh(nodePath, providerMjs) {
  return [
    '#!/bin/sh',
    'set -eu',
    'mode=${1:-}',
    'if [ -z "${ALOOP_APPROVED_SHA:-}" ] || [ "$PWD" != "$ALOOP_WORKTREE" ] || [ -z "${ALOOP_RUN_DIR:-}" ] || [ -z "${ALOOP_TASK_FILE:-}" ]; then',
    '  echo "bad evidence environment" >&2; exit 1',
    'fi',
    'case "${ALOOP_EVIDENCE_ORG:-}" in */test-evidence) ;; *) echo "bad evidence environment" >&2; exit 1;; esac',
    'if [ "$(git rev-parse HEAD)" != "$ALOOP_APPROVED_SHA" ] || [ -n "$(git status --porcelain)" ]; then',
    '  echo "bad evidence environment" >&2; exit 1',
    'fi',
    'if [ "$mode" = "missing" ]; then exit 0; fi',
    'if [ "$mode" = "outside" ]; then printf \'provider should never change this file\' > app.txt; fi',
    `if [ "$mode" = "encoded" ]; then exec '${nodePath.replace(/'/g, "'\\''")}' '${providerMjs.replace(/'/g, "'\\''")}' "$mode"; fi`,
    'outcome=passed',
    'if [ "$mode" = "failed" ]; then outcome=failed; fi',
    'time=$(date -u +"%Y-%m-%dT%H:%M:%S.000Z")',
    'write_summary() {',
    '  d="$ALOOP_EVIDENCE_OUT/$ALOOP_EVIDENCE_SCENARIO$1"',
    '  mkdir -p "$d"',
    '  printf \'{"scenario":"%s","startedAt":"%s","finishedAt":"%s","commit":"%s","dirty":false,"outcome":"%s","checks":[]}\' "$ALOOP_EVIDENCE_SCENARIO" "$time" "$time" "$ALOOP_APPROVED_SHA" "$outcome" > "$d/summary.json"',
    '  printf \'\\000\\377\\000\\200\' > "$d/artifact.bin"',
    '}',
    'write_summary ""',
    'if [ "$mode" = "multiple" ]; then write_summary "-additional"; fi',
    'if [ "$mode" = "failed" ]; then exit 1; fi',
    'exit 0',
    '',
  ].join('\n');
}

export async function pipelineFixture(
  t,
  { dir = null, plan = 'valid', modes = ['passed', 'failed'], hook = null } = {},
) {
  const sandbox = await scratch(t);
  const root = join(sandbox, 'source');
  const remote = join(sandbox, 'remote.git');
  const taskFile = join(sandbox, 'task.md');
  const prPath = join(sandbox, 'pr.json');
  const runDir = join(root, '.loop', 'runs', 'candidate');
  const selectionAttempts = join(sandbox, 'selections');
  const git = new GitFacade(root);
  const names = ['smoke', 'upgrade'];
  const useShell = process.platform !== 'win32';
  const catalog = Object.fromEntries(
    names.map((name, index) => [
      name,
      {
        description: `Exercise ${name}`,
        command: {
          argv: useShell ? ['sh', 'provider.sh', modes[index]] : [process.execPath, 'provider.mjs', modes[index]],
        },
      },
    ]),
  );
  await Promise.all([
    new GitFacade(sandbox).run(['init', '-b', 'master', root]),
    new GitFacade(sandbox).run(['init', '--bare', remote]),
  ]);
  await appendFile(
    join(root, '.git', 'config'),
    '[user]\n\temail = evidence@example.test\n\tname = Evidence fixture\n[core]\n\tautocrlf = false\n',
  );
  await git.run(['remote', 'add', 'origin', remote]);
  await Promise.all([
    writeFile(join(root, '.gitignore'), '.loop/\n'),
    writeFile(join(root, 'app.txt'), 'approved code\n'),
    writeFile(join(root, 'provider.mjs'), provider),
    writeFile(join(root, 'provider.sh'), providerSh(process.execPath, 'provider.mjs')),
    writeFile(join(sandbox, 'agent.sh'), agentSh(runDir, selectionAttempts, plan)),
    writeFile(taskFile, '# Fixture\n\n## Evidence\n\nRun relevant smoke scenarios.\n\n## Changelog\n'),
  ]);
  const agent = `
const fs = require('node:fs');
const { join } = require('node:path');
const [kind, permissions] = process.argv.slice(1);
const prompt = fs.readFileSync(0, 'utf8');
const run = ${JSON.stringify(runDir)};
if (kind === 'review') {
  fs.writeFileSync(join(run, 'verdict-round-1.json'), JSON.stringify({ verdict: 'APPROVED' }));
} else if (kind === 'selection') {
  if (permissions !== 'read-only' || !prompt.includes('Run relevant smoke scenarios.') || !prompt.includes('Exercise smoke')) {
    throw Error('selection prompt or permissions missing');
  }
  fs.appendFileSync(${JSON.stringify(selectionAttempts)}, 'selection\\n');
  const mode = ${JSON.stringify(plan)};
  if (mode === 'agent-failure') process.exit(1);
  const reason = 'Task requests smoke coverage';
  const empty = mode === 'empty';
  const selected = mode === 'incomplete' ? ['smoke'] : ['smoke', 'upgrade'];
  fs.writeFileSync(join(run, 'evidence-plan.json'), mode === 'malformed' ? 'bad JSON' : JSON.stringify({
    selected: empty ? [] : selected.map((name) => ({ name, reason })),
    skipped: empty ? ['smoke', 'upgrade'].map((name) => ({ name, reason: 'Docs only' })) : [],
    ...(empty ? { reason: 'Docs only' } : {}),
  }));
} else {
  fs.writeFileSync(join(run, 'pr.md'), 'Title: Evidence fixture\\n\\nFixture description.\\n');
}
`;
  await writeFile(
    join(root, 'loop.config.mjs'),
    `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const path = ${JSON.stringify(prPath)};
async function writePR({ body, base, remote, branch }) {
  const { stdout } = await promisify(execFile)('git', ['ls-remote', ${JSON.stringify(remote)}, 'refs/heads/' + branch]);
  writeFileSync(path, JSON.stringify({
    body, remote, headRefOid: stdout.split(/\\s+/)[0], url: 'https://github.com/example/evidence/pull/42',
    number: 42, isDraft: true, state: 'OPEN', baseRefName: base,
  }));
}
export default {
  phases: ['gate', 'review', 'evidence', 'pr-description', 'publish'],
  gate: [{ argv: ${JSON.stringify(useShell ? ['sh', '-c', 'echo ok'] : [process.execPath, '--version'])} }],
  worktreeRoot: ${JSON.stringify(join(sandbox, 'trees'))},
  evidence: ${JSON.stringify({ dir, scenarios: catalog, resources: { org: '~/test-evidence' } })},
  engines: { default: 'fake' },
  adapters: { fake: { command({ prompt, permissions }) {
    const kind = prompt.includes('Select evidence scenarios') ? 'selection' :
      prompt.includes('senior developer') ? 'review' : 'description';
    return ${
      useShell
        ? `{ command: 'sh', args: [${JSON.stringify(join(sandbox, 'agent.sh'))}, kind, permissions.join(',')], input: prompt };`
        : `{ command: process.execPath, args: ['-e', ${JSON.stringify(agent)}, kind, permissions.join(',')], input: prompt };`
    }
  } } },
  publish: { backend: {
    precheck() {},
    view() { return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null; },
    create: writePR,
    update: writePR,
  } },
};
`,
  );
  await git.run(['add', '.']);
  await git.run(['commit', '-m', 'test: set up evidence pipeline']);
  if (hook) {
    const hooks = join(sandbox, 'hooks');
    await mkdir(hooks);
    await writeFile(join(hooks, 'pre-commit'), `#!/bin/sh\n${hook}\n`, { mode: 0o755 });
    await git.run(['config', 'core.hooksPath', hooks]);
  }
  const args = { cwd: root, taskFile, name: 'candidate', yes: true, quiet: true, heartbeatMinutes: 0 };
  return {
    args,
    root,
    runDir,
    selectionAttempts,
    async run(options = {}) {
      const previousExitCode = process.exitCode;
      try {
        return await runLoop({ args: { ...args, ...options } });
      } finally {
        process.exitCode = previousExitCode;
      }
    },
    async entries() {
      return JSON.parse(await readFile(join(runDir, 'manifest.json'), 'utf8')).phases;
    },
    async final() {
      return (await this.entries()).findLast((entry) => entry.evidenceEvent === 'evidence-finished');
    },
    async pr() {
      return JSON.parse(await readFile(prPath, 'utf8'));
    },
  };
}
