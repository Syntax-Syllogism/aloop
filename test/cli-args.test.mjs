import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLoopArgs } from '../bin/loop.mjs';

test('parseLoopArgs validates task options and numeric bounds', () => {
  const args = parseLoopArgs([
    '--task-file',
    'wi.md',
    '--task',
    'do it',
    '--name',
    'my-name',
    '--phases',
    'implement, gate',
    '--max-rounds',
    '2',
    '--base-branch',
    'other-branch',
    '-y',
  ]);
  assert.equal(args.taskFile, 'wi.md');
  assert.equal(args.task, 'do it');
  assert.equal(args.name, 'my-name');
  assert.deepEqual(args.phases, ['implement', 'gate']);
  assert.equal(args.maxRounds, 2);
  assert.equal(args.baseBranch, 'other-branch');
  assert.equal(args.yes, true);
  assert.equal(parseLoopArgs(['--preset', 'work-item']).preset, 'work-item');
  assert.deepEqual(parseLoopArgs(['status', 'demo', '--json']), {
    command: 'status',
    runName: 'demo',
    name: undefined,
    json: true,
    metrics: undefined,
    olderThanDays: undefined,
    task: undefined,
    taskFile: undefined,
    branch: undefined,
    baseBranch: undefined,
    engine: undefined,
    model: undefined,
    effort: undefined,
    overrideEngine: undefined,
    config: undefined,
    phases: undefined,
    maxRounds: undefined,
    noJudge: undefined,
    noEvidence: undefined,
    onRepeat: undefined,
    from: undefined,
    resume: undefined,
    note: undefined,
    noteFile: undefined,
    yes: undefined,
    noWorktree: undefined,
    noTui: undefined,
    quiet: undefined,
    noQuiet: undefined,
    heartbeatMinutes: undefined,
    dryRun: undefined,
    preset: undefined,
    force: undefined,
    branches: undefined,
    runNames: undefined,
    repo: undefined,
    intervalMs: undefined,
    once: undefined,
    timeoutMs: undefined,
    only: undefined,
    format: undefined,
    initial: undefined,
  });
  assert.deepEqual(parseLoopArgs(['init', '--preset', 'work-item', '--force']), {
    command: 'init',
    runName: undefined,
    task: undefined,
    taskFile: undefined,
    name: undefined,
    branch: undefined,
    baseBranch: undefined,
    engine: undefined,
    model: undefined,
    effort: undefined,
    overrideEngine: undefined,
    config: undefined,
    phases: undefined,
    maxRounds: undefined,
    noJudge: undefined,
    noEvidence: undefined,
    onRepeat: undefined,
    from: undefined,
    resume: undefined,
    note: undefined,
    noteFile: undefined,
    yes: undefined,
    noWorktree: undefined,
    noTui: undefined,
    quiet: undefined,
    noQuiet: undefined,
    heartbeatMinutes: undefined,
    dryRun: undefined,
    json: undefined,
    metrics: undefined,
    olderThanDays: undefined,
    preset: 'work-item',
    force: true,
    branches: undefined,
    runNames: undefined,
    repo: undefined,
    intervalMs: undefined,
    once: undefined,
    timeoutMs: undefined,
    only: undefined,
    format: undefined,
    initial: undefined,
  });
  assert.equal(parseLoopArgs(['-f', 'wi.md', '--config', 'configs/fast.mjs']).config, 'configs/fast.mjs');
  assert.equal(parseLoopArgs(['-f', 'wi.md', '--resume', '--engine', 'agy', '--override-engine']).overrideEngine, true);
  assert.equal(parseLoopArgs(['-f', 'wi.md', '--note', 'finish']).note, 'finish');
  assert.equal(parseLoopArgs(['-f', 'wi.md', '--note-file', 'note.md']).noteFile, 'note.md');
  assert.throws(() => parseLoopArgs(['-f', 'wi.md', '--max-rounds', 'zero']), /positive integer/);
});
