import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseLoopArgs, runOperationalCommand } from '../bin/loop.mjs';
import { loadConfig } from '../src/config.mjs';
import { normalizeEvidencePlan, validateEvidenceSummary } from '../src/evidence.mjs';
import { GitFacade } from '../src/git.mjs';
import { runLoop } from '../src/pipeline.mjs';
import { publishingAttestation } from '../src/policy.mjs';
import { watchRuns } from '../src/run-read.mjs';

const approvedSha = 'a'.repeat(40);
const currentSha = 'b'.repeat(40);
const scenarios = {
  smoke: { description: 'Exercise core behavior', command: { argv: ['node', 'smoke.mjs'] } },
};

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'aloop-evidence-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('evidence config validates scenario definitions and placement', async (t) => {
  const root = await scratch(t);
  const configPath = join(root, 'loop.config.mjs');
  const valid = { phases: ['review', 'evidence', 'pr-description'], timeoutMs: 456, evidence: { scenarios } };
  const load = async (overrides = {}) => {
    await writeFile(configPath, `export default ${JSON.stringify({ ...valid, ...overrides })}`);
    return loadConfig(root);
  };
  const config = await load();
  assert.equal(config.evidence.dir, null);
  assert.equal(config.evidence.timeoutMs, 456);
  assert.deepEqual(config.evidence.scenarios.smoke.command.argv, ['node', 'smoke.mjs']);
  assert.ok(config.resolvedPhases[1].outputs.includes('evidence-commit'));
  for (const [evidence, expected] of [
    [null, /requires an evidence config block/],
    [{}, /non-empty evidence.scenarios/],
    [{ scenarios: { Bad: scenarios.smoke } }, /Invalid evidence scenario name/],
    [{ scenarios: { smoke: { command: 'true' } } }, /smoke.description/],
    [{ scenarios: { smoke: { description: 'test' } } }, /smoke.command/],
    [{ scenarios, dir: '/abs' }, /evidence.dir/],
    [{ scenarios, dir: 'C:\\abs' }, /evidence.dir/],
    [{ scenarios, dir: 'docs/../other' }, /evidence.dir/],
    [{ scenarios, dir: '.git/hooks' }, /evidence.dir/],
    [{ scenarios, timeoutMs: -1 }, /evidence.timeoutMs/],
    [{ scenarios, resources: { out: 'collision' } }, /evidence.resources.out/],
  ]) {
    await assert.rejects(load({ evidence }), expected);
  }
  for (const [phases, expected] of [
    [['evidence', 'review'], /after the final verdict/],
    [['review', 'evidence', 'evidence'], /at most one/],
    [['review', 'pr-description', 'evidence'], /before PR description/],
    [['review', 'evidence', 'docs', 'publish'], /"docs" must run before evidence/],
  ]) {
    await assert.rejects(load({ phases }), expected);
  }
});

test('evidence phases reject explicit hermetic settings and run on the host with run-level defaults', async (t) => {
  const root = await scratch(t);
  const configPath = join(root, 'loop.config.mjs');
  const load = async (evidencePhase) => {
    const config = {
      phases: [{ name: 'review', hermetic: true }, evidencePhase, 'pr-description'],
      hermetic: { image: 'review-image' },
      evidence: { scenarios },
    };
    await writeFile(configPath, `export default ${JSON.stringify(config)}`);
    return loadConfig(root);
  };
  const { resolvedPhases } = await load('evidence');
  assert.equal(resolvedPhases[0].hermetic.image, 'review-image');
  assert.equal(resolvedPhases[1].hermetic, null);
  for (const hermetic of [true, { image: 'evidence-image' }, false, null]) {
    await assert.rejects(load({ name: 'evidence', hermetic }), /Evidence phase "evidence".*hermetic setting/);
  }
  await assert.rejects(
    load({ name: 'dogfood', kind: 'evidence', hermetic: true }),
    /Evidence phase "dogfood".*hermetic setting/,
  );
});

test('manifest v1 validates real provider summaries and rejects contract violations', async () => {
  for (const name of ['checkr', 'warden-base']) {
    const summary = JSON.parse(await readFile(new URL(`./fixtures/evidence/${name}.json`, import.meta.url), 'utf8'));
    const context = { approvedSha: summary.commit, scenario: summary.scenario };
    assert.deepEqual(validateEvidenceSummary(summary, context).problems, ['dirty tree']);
    assert.deepEqual(validateEvidenceSummary({ ...summary, dirty: false }, context), { valid: true, problems: [] });
    const invalid = validateEvidenceSummary(
      {
        ...summary,
        dirty: false,
        commit: '0'.repeat(40),
        outcome: 'unknown',
        checks: [{ name: 'check' }],
        startedAt: undefined,
        schemaVersion: 2,
        artifacts: ['../../outside'],
      },
      context,
    );
    assert.equal(invalid.valid, false);
    for (const expected of [
      /commit mismatch/,
      /unknown outcome/,
      /invalid check/,
      /startedAt/,
      /schemaVersion/,
      /artifacts/,
    ]) {
      assert.match(invalid.problems.join('\n'), expected);
    }
    assert.match(
      validateEvidenceSummary(summary, { ...context, scenario: 'other' }).problems.join('\n'),
      /scenario mismatch/,
    );
  }
});

test('selection validates reasons, warns about unknown names, and rejects omissions', () => {
  const warnings = [];
  const warn = (message) => warnings.push(message);
  const plan = normalizeEvidencePlan(
    {
      selected: [{ name: 'missing', reason: 'Unknown' }],
      skipped: [{ name: 'smoke', reason: ' No runtime changes ' }],
      reason: 'Docs only',
    },
    scenarios,
    warn,
  );
  assert.deepEqual(plan, {
    selected: [],
    skipped: [{ name: 'smoke', reason: 'No runtime changes' }],
    reason: 'Docs only',
  });
  assert.match(warnings[0], /missing/);
  assert.throws(
    () => normalizeEvidencePlan({ selected: [], skipped: [], reason: 'Docs only' }, scenarios, warn),
    /missing: smoke/,
  );
  for (const entries of ['selected', 'skipped']) {
    assert.throws(
      () =>
        normalizeEvidencePlan(
          { selected: [], skipped: [], [entries]: [{ name: 'smoke', reason: ' ' }] },
          scenarios,
          warn,
        ),
      /evidence scenario "smoke" needs a reason/,
    );
  }
  assert.throws(
    () =>
      normalizeEvidencePlan(
        {
          selected: [{ name: 'smoke', reason: 'one' }],
          skipped: [{ name: 'smoke', reason: 'two' }],
        },
        scenarios,
        warn,
      ),
    /duplicate/,
  );
});

test('publish attestation accepts only the completed scoped commit recorded after gate-backed approval', () => {
  const gate = { role: 'gate', status: 'completed', outputSha: approvedSha };
  const review = { role: 'verdict', status: 'completed', verdict: { verdict: 'APPROVED', sha: approvedSha } };
  const entry = {
    role: 'evidence',
    status: 'completed',
    inputSha: approvedSha,
    outputSha: currentSha,
    evidence: { committed: true },
  };
  const attest = (...entries) => publishingAttestation({ manifest: { entries } }, currentSha);
  assert.deepEqual(attest(gate, review, entry), { approvedSha, currentSha, evidenceCommit: true });
  assert.match(attest(gate, review, { ...entry, inputSha: currentSha }).reason, /does not match/);
  assert.match(attest(gate, review, { ...entry, evidence: {} }).reason, /does not match/);
  assert.match(attest(gate, review, entry, { ...entry, status: 'stalled' }).reason, /does not match/);
  assert.match(attest(gate, entry, review).reason, /does not match/);
  assert.match(attest(review, gate, entry).reason, /no passing gate receipt/);
  assert.deepEqual(
    attest(
      gate,
      {
        role: 'review-override',
        status: 'completed',
        reason: 'repeated-blockers',
        outputSha: approvedSha,
      },
      entry,
    ),
    { approvedSha, currentSha, evidenceCommit: true, overridden: true },
  );
});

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
}
if (mode === 'failed') process.exitCode = 1;
`;

async function pipelineFixture(t, { dir = null, plan = 'valid', modes = ['passed', 'failed'], hook = null } = {}) {
  const sandbox = await scratch(t);
  const root = join(sandbox, 'source');
  const remote = join(sandbox, 'remote.git');
  const taskFile = join(sandbox, 'task.md');
  const prPath = join(sandbox, 'pr.json');
  const runDir = join(root, '.loop', 'runs', 'candidate');
  const selectionAttempts = join(sandbox, 'selections');
  const git = new GitFacade(root);
  const names = ['smoke', 'upgrade'];
  const catalog = Object.fromEntries(
    names.map((name, index) => [
      name,
      { description: `Exercise ${name}`, command: { argv: [process.execPath, 'provider.mjs', modes[index]] } },
    ]),
  );
  await new GitFacade(sandbox).run(['init', '-b', 'master', root]);
  await new GitFacade(sandbox).run(['init', '--bare', remote]);
  await git.run(['config', 'user.email', 'evidence@example.test']);
  await git.run(['config', 'user.name', 'Evidence fixture']);
  await git.run(['config', 'core.autocrlf', 'false']);
  await git.run(['remote', 'add', 'origin', remote]);
  await writeFile(join(root, '.gitignore'), '.loop/\n');
  await writeFile(join(root, 'app.txt'), 'approved code\n');
  await writeFile(join(root, 'provider.mjs'), provider);
  await writeFile(taskFile, '# Fixture\n\n## Evidence\n\nRun relevant smoke scenarios.\n\n## Changelog\n');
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
  gate: [{ argv: [process.execPath, '--version'] }],
  worktreeRoot: ${JSON.stringify(join(sandbox, 'trees'))},
  evidence: ${JSON.stringify({ dir, scenarios: catalog, resources: { org: '~/test-evidence' } })},
  engines: { default: 'fake' },
  adapters: { fake: { command({ prompt, permissions }) {
    const kind = prompt.includes('Select evidence scenarios') ? 'selection' :
      prompt.includes('senior developer') ? 'review' : 'description';
    return { command: process.execPath, args: ['-e', ${JSON.stringify(agent)}, kind, permissions.join(',')], input: prompt };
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

test('run-dir evidence publishes the approved SHA and surfaces receipts and watch events', async (t) => {
  const fixture = await pipelineFixture(t);
  let ran = false;
  const controller = new AbortController();
  const events = watchRuns({
    repos: [fixture.root],
    signal: controller.signal,
    sleep: async () => {
      if (ran) return controller.abort();
      ran = true;
      assert.equal((await fixture.run()).stalled, null);
    },
  });
  const evidenceEvents = [];
  for await (const event of events) if (event.type.startsWith('evidence-')) evidenceEvents.push(event);
  assert.deepEqual(
    evidenceEvents.map(({ type }) => type),
    ['evidence-started', 'evidence-scenario-finished', 'evidence-scenario-finished', 'evidence-finished'],
  );
  const final = await fixture.final();
  assert.equal(final.inputSha, final.outputSha);
  assert.equal(final.evidence.outcome, 'attention');
  assert.equal(final.evidence.committed, false);
  assert.deepEqual(
    final.evidence.receipts.map(({ outcome, valid }) => [outcome, valid]),
    [
      ['passed', true],
      ['failed', true],
    ],
  );
  assert.equal(
    JSON.parse(await readFile(join(fixture.runDir, 'evidence', 'smoke.summary.json'), 'utf8')).scenario,
    'smoke',
  );
  const pr = await fixture.pr();
  assert.equal(pr.headRefOid, final.inputSha);
  assert.match(pr.body, /## Evidence[\s\S]*upgrade \| failed \| yes/);
  for (const command of ['status', 'inspect']) {
    const lines = [];
    await runOperationalCommand(
      { command, runName: 'candidate' },
      {
        cwd: fixture.root,
        output: { log: (line) => lines.push(line), error: (line) => lines.push(line) },
      },
    );
    assert.match(lines.join('\n'), /evidence : attention[\s\S]*upgrade: failed/);
  }
});

test('commit mode publishes one scoped commit and resume reruns from the approved SHA', async (t) => {
  const fixture = await pipelineFixture(t, { dir: 'docs/evidence', modes: ['multiple', 'passed'] });
  const run = await fixture.run();
  assert.equal(run.stalled, null);
  const git = new GitFacade(run.worktree);
  const first = await fixture.final();
  assert.equal(first.evidence.committed, true);
  assert.equal(first.evidence.outcome, 'passed');
  assert.equal(first.evidence.receipts[0].summaryPaths.length, 2);
  assert.equal(first.outputSha, (await fixture.pr()).headRefOid);
  assert.equal(await git.revParse('HEAD^'), first.inputSha);
  const files = (await git.output(['diff', '--name-only', 'HEAD^'])).split('\n');
  assert.equal(files.length, 6);
  assert.ok(files.every((file) => file.startsWith('docs/evidence/')));
  assert.deepEqual(
    await readFile(join(run.worktree, 'docs/evidence/smoke/artifact.bin')),
    Buffer.from([0, 255, 0, 128]),
  );
  const resumed = await fixture.run({ resume: true, from: 'evidence' });
  assert.equal(resumed.stalled, null);
  const second = await fixture.final();
  assert.equal(second.evidence.committed, true, JSON.stringify(second.evidence));
  assert.equal(second.inputSha, first.inputSha);
  assert.notEqual(second.outputSha, first.outputSha);
  assert.equal(await git.revParse('HEAD^'), first.inputSha);
  assert.equal(second.outputSha, (await fixture.pr()).headRefOid);
  assert.equal((await readFile(fixture.selectionAttempts, 'utf8')).trim().split('\n').length, 2);
});

test('scope violations stall without altering unrelated changes or publishing', async (t) => {
  const fixture = await pipelineFixture(t, { dir: 'docs/evidence', modes: ['outside', 'passed'] });
  const run = await fixture.run();
  assert.match(run.stalled.reason, /evidence commit touched files outside docs\/evidence: app.txt/);
  assert.match(await readFile(join(run.worktree, 'app.txt'), 'utf8'), /should never change/);
  assert.equal((await fixture.final()).evidence.committed, false);
  await assert.rejects(fixture.pr(), { code: 'ENOENT' });
});

test('a rejected evidence commit restores its directory and still publishes', async (t) => {
  const fixture = await pipelineFixture(t, { dir: 'docs/evidence', modes: ['passed', 'passed'], hook: 'exit 1' });
  const run = await fixture.run();
  assert.equal(run.stalled, null);
  const final = await fixture.final();
  assert.equal(final.evidence.committed, false);
  assert.match(final.evidence.reason, /evidence execution failed/);
  assert.equal(await new GitFacade(run.worktree).status(), '');
  assert.equal((await fixture.pr()).headRefOid, final.inputSha);
});

test('a hook that stages code stalls the phase and leaves the offending commit intact', async (t) => {
  const fixture = await pipelineFixture(t, {
    dir: 'docs/evidence',
    modes: ['passed', 'passed'],
    hook: "printf 'hook change\\n' > app.txt && git add -- app.txt",
  });
  const run = await fixture.run();
  assert.match(run.stalled.reason, /evidence commit touched files outside docs\/evidence: app.txt/);
  const git = new GitFacade(run.worktree);
  assert.match(await git.output(['show', 'HEAD:app.txt']), /hook change/);
  assert.equal((await fixture.final()).evidence.committed, false);
  await assert.rejects(fixture.pr(), { code: 'ENOENT' });
});

test('an interrupted commit-mode attempt restores only its pending output and reuses the saved plan', async (t) => {
  const fixture = await pipelineFixture(t, { dir: 'docs/evidence', modes: ['passed', 'passed'] });
  const run = await fixture.run();
  assert.equal(run.stalled, null);
  const final = await fixture.final();
  const git = new GitFacade(run.worktree);
  const statePath = join(fixture.runDir, 'state.json');
  const manifestPath = join(fixture.runDir, 'manifest.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const evidenceStarted = manifest.phases.findIndex(({ evidenceEvent }) => evidenceEvent === 'evidence-started');
  const previousCommit = manifest.phases[evidenceStarted];
  await git.run(['reset', '--hard', final.inputSha]);
  await mkdir(join(run.worktree, 'docs/evidence/smoke'), { recursive: true });
  await writeFile(join(run.worktree, 'docs/evidence/smoke/summary.json'), 'interrupted output');
  await writeFile(statePath, JSON.stringify({ ...state, completed: ['gate', 'review'], status: 'running' }));
  await writeFile(
    manifestPath,
    JSON.stringify({
      ...manifest,
      phases: [
        ...manifest.phases.slice(0, evidenceStarted),
        { ...previousCommit, evidenceReplacesSha: final.outputSha },
      ],
    }),
  );
  assert.equal((await fixture.run({ resume: true })).stalled, null);
  const resumedEvidence = (await fixture.final()).evidence;
  assert.equal(resumedEvidence.outcome, 'passed', JSON.stringify(resumedEvidence));
  assert.equal((await readFile(fixture.selectionAttempts, 'utf8')).trim().split('\n').length, 1);
});

test('advisory results still publish when summaries or a selection are unavailable', async (t) => {
  const cases = /** @type {Array<[string, NonNullable<Parameters<typeof pipelineFixture>[1]>, string, RegExp]>} */ ([
    ['missing', { modes: ['missing', 'passed'] }, 'attention', /no summary.json written/],
    ['malformed', { plan: 'malformed' }, 'attention', /invalid-plan/],
    ['incomplete', { plan: 'incomplete' }, 'attention', /invalid-plan/],
    ['agent failure', { plan: 'agent-failure' }, 'attention', /invalid-plan/],
    ['no selection', { plan: 'empty' }, 'none-selected', /No evidence scenarios selected: Docs only/],
    ['flag', {}, 'skipped', /disabled-by-flag/],
  ]);
  for (const [mode, options, expected, message] of cases) {
    await t.test(mode, async (t) => {
      const fixture = await pipelineFixture(t, options);
      const { noEvidence } = parseLoopArgs(mode === 'flag' ? ['--no-evidence'] : []);
      assert.equal((await fixture.run({ noEvidence })).stalled, null);
      const final = await fixture.final();
      assert.equal(final.evidence.outcome, expected);
      assert.match((await fixture.pr()).body, message);
      if (['malformed', 'incomplete', 'agent failure'].includes(mode)) {
        assert.equal((await readFile(fixture.selectionAttempts, 'utf8')).trim().split('\n').length, 2);
        assert.deepEqual(final.evidence.receipts, []);
      }
      if (mode === 'flag') {
        assert.equal((await fixture.run({ resume: true })).stalled, null);
        assert.equal((await fixture.final()).evidence.receipts.length, 2);
      }
    });
  }
});

test('dry run lists configured scenarios without invoking the selector', async (t) => {
  const fixture = await pipelineFixture(t);
  const lines = [];
  const original = console.log;
  console.log = (line) => lines.push(line);
  try {
    assert.equal((await fixture.run({ dryRun: true })).stalled, null);
  } finally {
    console.log = original;
  }
  assert.match(lines.join('\n'), /agent will select scenarios at run time[\s\S]*smoke: Exercise smoke/);
  await assert.rejects(readFile(fixture.selectionAttempts), { code: 'ENOENT' });
});
