import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { formatWatchEvent } from '../src/watch-format.mjs';

const at = new Date(2026, 11, 14, 15, 52, 10).toISOString();
const repo = join('checkout', 'tools');
const prUrl = 'https://github.com/o/r/pull/1';

/** @type {[{ type: string } & Record<string, any>, string][]} */
const cases = [
  [{ type: 'snapshot', currentPhase: 'implement', status: 'running' }, 'snapshot  implement  running'],
  [
    { type: 'appeared', currentPhase: 'publish', status: 'completed', verdict: 'APPROVED', prUrl },
    'appeared  publish  completed  APPROVED  ' + prUrl,
  ],
  [{ type: 'removed', prUrl }, 'removed'],
  [
    { type: 'status', currentPhase: 'publish', from: 'running', to: 'completed', verdict: 'APPROVED', prUrl },
    'publish  running → completed  APPROVED  ' + prUrl,
  ],
  [
    {
      type: 'status',
      currentPhase: 'review',
      from: 'running',
      to: 'stalled',
      stalled: { reason: 'gate failed' },
      prUrl,
    },
    'review  running → stalled  gate failed',
  ],
  [
    { type: 'phase', from: 'implement', to: 'gate', status: 'running', gateStatus: 'failed', verdict: 'APPROVED' },
    'implement → gate  running',
  ],
  [{ type: 'phase', from: 'gate', to: 'review', status: 'running', gateStatus: 'completed' }, 'gate → review  running'],
  [
    { type: 'phase', from: 'gate', to: 'repair', status: 'running', gateStatus: 'failed' },
    'gate → repair  running  gate failed',
  ],
  [
    { type: 'phase', from: 'review-security', to: 'repair', status: 'running', verdict: 'BLOCKED' },
    'review-security → repair  running  BLOCKED',
  ],
  [{ type: 'decision', decision: { message: 'same blocker' } }, 'decision  same blocker'],
  [{ type: 'evidence-started', approvedSha: 'abc' }, 'evidence-started'],
  [
    { type: 'evidence-scenario-finished', receipt: { scenario: 'smoke', outcome: 'passed' } },
    'evidence-scenario-finished  smoke  passed',
  ],
  [{ type: 'evidence-finished', evidence: { outcome: 'attention' } }, 'evidence-finished  attention'],
  [
    { type: 'network-lost', network: { phase: 'gate', detail: 'DNS lookup failed' } },
    'network lost  gate  DNS lookup failed',
  ],
  [{ type: 'network-restored', network: { phase: 'gate', detail: 'old detail' } }, 'network restored  gate'],
  [{ type: 'usage-limit', usageLimit: { phase: 'review', resetsAt: at } }, 'usage limit  review  resets ' + at],
  [{ type: 'usage-limit', usageLimit: { phase: 'review' } }, 'usage limit  review'],
  [{ type: 'future-event', prUrl }, 'future-event'],
  [{ type: 'snapshot', currentPhase: null, status: 'running', verdict: null, prUrl: null }, 'snapshot  -  running'],
  [{ type: 'phase', from: null, status: 'running', gateStatus: null }, '- → -  running'],
  [{ type: 'status', to: 'stalled', stalled: null }, '-  - → stalled'],
  [{ type: 'network-lost', network: null }, 'network lost  -'],
  [{ type: 'usage-limit', usageLimit: null }, 'usage limit  -'],
];

test('compact watch displays each event with its relevant fields', () => {
  for (const [event, expected] of cases) {
    assert.equal(formatWatchEvent({ at, repo, name: 'aloop-x', ...event }), '15:52:10 aloop-x  ' + expected);
  }
});

test('compact watch prefixes the repository and preserves long run names and URLs', () => {
  const name = 'x'.repeat(150);
  const longUrl = prUrl + '0'.repeat(150);
  const event = { type: 'snapshot', at, repo, name, status: 'completed', prUrl: longUrl };
  assert.equal(
    formatWatchEvent(event, { showRepo: true }),
    '15:52:10 tools/' + name + '  snapshot  -  completed  ' + longUrl,
  );
});

test('compact watch strips ANSI and control characters and limits free text to one line', () => {
  const prefix = 'reason next line ';
  const detail = '\x1b[31mreason\x1b[0m\r\n\0\tnext\u2028line ' + 'x'.repeat(140);
  for (const event of [
    { type: 'decision', decision: { message: detail } },
    { type: 'network-lost', network: { phase: 'review', detail } },
    { type: 'status', from: 'running', to: 'stalled', stalled: { reason: detail } },
  ]) {
    const line = formatWatchEvent({ at, name: 'aloop-x', ...event });
    assert.doesNotMatch(line, /[\p{Cc}\u2028\u2029]/u);
    assert.equal(line.split('  ').at(-1), prefix + 'x'.repeat(120 - prefix.length));
  }
});

test('compact timeouts show idle time without a run name', () => {
  for (const [idleMs, expected] of [
    [600_003, '10m'],
    [65_000, '1m5s'],
    [45_000, '45s'],
    [15, '0.015s'],
  ]) {
    const event = { type: 'timeout', at, idleMs };
    assert.equal(formatWatchEvent(event, { showRepo: true }), '15:52:10 timeout  idle ' + expected);
  }
});
