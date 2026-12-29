import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeEvidenceConfig } from '../src/config.mjs';

test('normalizeEvidenceConfig rejects non-object evidence values', () => {
  assert.throws(() => normalizeEvidenceConfig(false, 1000), {
    name: 'Error',
    message: 'evidence must be an object.',
  });
  assert.throws(() => normalizeEvidenceConfig('scenario', 1000), {
    name: 'Error',
    message: 'evidence must be an object.',
  });
  assert.throws(() => normalizeEvidenceConfig([], 1000), {
    name: 'Error',
    message: 'evidence must be an object.',
  });
  assert.equal(normalizeEvidenceConfig(null, 1000), null);
});

test('normalizeEvidenceConfig validates nested object maps and keeps valid config', () => {
  assert.deepEqual(normalizeEvidenceConfig({}, 1500), {
    dir: null,
    resources: {},
    timeoutMs: 1500,
    scenarios: {},
  });
  assert.throws(() => normalizeEvidenceConfig({ resources: [] }, 1500), {
    name: 'Error',
    message: 'evidence.resources must be an object.',
  });
  assert.throws(() => normalizeEvidenceConfig({ scenarios: 'smoke' }, 1500), {
    name: 'Error',
    message: 'evidence.scenarios must be an object.',
  });
  assert.throws(() => normalizeEvidenceConfig({ scenarios: { smoke: [] } }, 1500), {
    name: 'Error',
    message: 'evidence.scenarios.smoke must be an object.',
  });
});
