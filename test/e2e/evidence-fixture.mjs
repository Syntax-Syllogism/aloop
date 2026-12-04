import { join } from 'node:path';
import { writeJson } from './fake-agent.mjs';

const timestamp = new Date().toISOString();
await writeJson(join(process.env.ALOOP_EVIDENCE_OUT, 'summary.json'), {
  scenario: process.env.ALOOP_EVIDENCE_SCENARIO,
  startedAt: timestamp,
  finishedAt: timestamp,
  commit: process.env.ALOOP_APPROVED_SHA,
  dirty: false,
  outcome: 'passed',
  checks: [{ name: 'fixture evidence command ran', outcome: 'passed' }],
});
