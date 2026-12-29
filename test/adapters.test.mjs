import './fast-process-identity.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderAgyEvent, renderOpencodeEvent } from '../src/adapters.mjs';

function agyTool(parameters) {
  return renderAgyEvent({
    event: 'step_update',
    step_update: {
      step_type: 'tool',
      state: 'ACTIVE',
      tool_name: 'run_command',
      tool_info: { parameters },
    },
  });
}

test('agy tool summaries prefer named keys regardless of object order', () => {
  assert.equal(agyTool({ Other: 'alpha', CommandLine: '  echo   hi ' }), '  → run_command echo hi\n');
  assert.equal(agyTool({ Command: '  do  it ' }), '  → run_command do it\n');
});

test('agy tool summaries fall back to the first non-empty string value', () => {
  assert.equal(agyTool({ Extra: '  hello   world ' }), '  → run_command hello world\n');
  assert.equal(agyTool({ Extra: 'first', More: 'second' }), '  → run_command first\n');
});

test('agy tool summaries omit details when parameters have no non-empty string or are not an object', () => {
  assert.equal(agyTool({ Count: 1, Enabled: true }), '  → run_command\n');
  assert.equal(agyTool({ CommandLine: '   ' }), '  → run_command\n');
  assert.equal(agyTool('run'), '  → run_command\n');
  assert.equal(agyTool(null), '  → run_command\n');
});

function opencodeTool(input) {
  return renderOpencodeEvent({
    type: 'tool_use',
    part: { tool: 'bash', state: { status: 'completed', input } },
  });
}

test('opencode tool summaries use known and filePath fields before falling back to the first string', () => {
  assert.equal(opencodeTool({ Extra: 'wrong', command: 'npm test' }), '  → bash npm test\n');
  assert.equal(opencodeTool({ filePath: '  src/a.js ' }), '  → bash src/a.js\n');
  assert.equal(opencodeTool({ Extra: 'first', filePath: '  src/a.js ' }), '  → bash src/a.js\n');
  assert.equal(opencodeTool({ Extra: '  hello   world ' }), '  → bash hello world\n');
});

test('opencode tool summaries omit details when inputs have no usable string or are not objects', () => {
  assert.equal(opencodeTool({ Count: 1, Enabled: true }), '  → bash\n');
  assert.equal(opencodeTool({ filePath: '   ' }), '  → bash\n');
  assert.equal(opencodeTool('plain'), '  → bash\n');
  assert.equal(opencodeTool(null), '  → bash\n');
});
