import './fast-process-identity.mjs';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runOperationalCommand } from '../bin/loop.mjs';
import { loadConfig } from '../src/config.mjs';
import { normalizeEvidencePlan, validateEvidenceSummary } from '../src/evidence.mjs';
import { GitFacade } from '../src/git.mjs';
import { publishingAttestation } from '../src/policy.mjs';
import { watchRuns } from '../src/run-read.mjs';
import { approvedSha, currentSha, scenarios, scratch, pipelineFixture } from './evidence-fixtures.mjs';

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

test('the evidence commit preserves large UTF-8 and non-UTF-8 text artifacts byte for byte', async (t) => {
  const fixture = await pipelineFixture(t, { dir: 'docs/evidence', modes: ['encoded', 'passed'] });
  const run = await fixture.run();
  assert.equal(run.stalled, null);
  const entry = await fixture.final();
  assert.equal(entry.evidence.committed, true, JSON.stringify(entry.evidence));
  const blob = async (name) => {
    const { stdout } = await promisify(execFile)('git', ['show', `${entry.outputSha}:docs/evidence/smoke/${name}`], {
      cwd: run.worktree,
      encoding: 'buffer',
    });
    return stdout;
  };
  const multibyte = Buffer.from(('é€'.repeat(61) + '\n').repeat(3000));
  assert.ok((await blob('utf8.txt')).equals(multibyte), 'UTF-8 blob changed');
  assert.ok((await blob('legacy.txt')).equals(Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a])), 'legacy blob changed');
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
