// @ts-check

import assert from 'node:assert/strict';
import test from 'node:test';

/** @typedef {import('../src/types.js').Config} Config */
/** @typedef {import('../src/types.js').PhaseDescriptor} PhaseDescriptor */
/** @typedef {import('../src/types.js').Verdict} Verdict */
/** @typedef {import('../src/types.js').Adapter} Adapter */

/** @type {PhaseDescriptor} */
const phase = {
  name: 'implement',
  kind: 'agent',
  prompt: 'implement',
  inputs: ['task'],
  outputs: ['commit'],
  postconditions: [],
  permissions: ['write-worktree'],
  optional: false,
  retry: { maxAttempts: 1 },
};

/** @type {Verdict} */
const verdict = { verdict: 'APPROVED', blocking: [], nits: [], summary: '' };

/** @type {Adapter} */
const adapter = {
  command: ({ prompt }) => ({ command: 'agent', args: [prompt] }),
};

/** @type {Partial<Config> & Pick<Config, 'adapters'>} */
const config = { resolvedPhases: [phase], adapters: { local: adapter } };

/** @type {Config['engines']} */
const configuredEngines = {
  default: { name: 'claude' },
  docs: { model: 'claude-haiku-5-5' },
};

/** @type {import('../src/types.js').EvidenceConfig} */
const evidence = {
  dir: null,
  resources: { org: 'test-org' },
  scenarios: { smoke: { description: 'Smoke check', command: { kind: 'argv', argv: ['node'], display: 'node' } } },
  timeoutMs: 1200,
};

/** @type {import('../src/types.js').EvidenceSummary} */
const summary = {
  scenario: 'smoke',
  startedAt: '2026-12-03T00:00:00Z',
  finishedAt: '2026-12-03T00:01:00Z',
  commit: 'a'.repeat(40),
  dirty: false,
  outcome: 'passed',
  checks: [],
};

/** @type {import('../src/types.js').EvidenceReceipt} */
const receipt = {
  scenario: summary.scenario,
  outcome: summary.outcome,
  valid: true,
  problems: [],
  summaryPath: 'evidence/smoke.summary.json',
  durationMs: 60_000,
};

if (false) {
  // @ts-expect-error Verdicts must use the two supported outcomes.
  verdict.verdict = 'PENDING';
  // @ts-expect-error Phase names are strings.
  phase.name = 1;
  // @ts-expect-error Configured adapters must expose command().
  config.adapters = { broken: {} };
  // @ts-expect-error A valid summary must describe a clean worktree.
  summary.dirty = true;
  // @ts-expect-error Receipts use the contract outcomes or invalid.
  receipt.outcome = 'unknown';
}

test('shared type-contract fixtures retain valid runtime shapes', () => {
  assert.equal(phase.kind, 'agent');
  assert.equal(verdict.verdict, 'APPROVED');
  assert.equal(evidence.scenarios[receipt.scenario].command.kind, 'argv');
  assert.equal(typeof configuredEngines.docs === 'string' ? null : configuredEngines.docs.model, 'claude-haiku-5-5');
  assert.equal(
    config.adapters.local.command({
      prompt: 'test',
      cwd: '.',
      addDirs: [],
      permissions: ['read-only'],
    }).command,
    'agent',
  );
});
