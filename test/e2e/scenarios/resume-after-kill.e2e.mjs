import { join } from 'node:path';
import { implementation } from '../harness.mjs';
import { readJson } from '../fake-agent.mjs';

export const name = 'resume-after-kill';
export const description = 'Recovers an interrupted implementation from its commit without replaying the agent.';

export async function run(h) {
  const marker = join(h.root, 'implement-postcondition');
  const fixture = await h.fixture({ script: { implement: [{ ...implementation, signal: `${marker}.armed` }] } });
  const killed = await fixture.run(name, [], { interruptAt: marker });
  const before = await fixture.state(name);
  const interruptedHead = await fixture.git(before.worktree, 'rev-parse', 'HEAD');
  h.check('CLI killed during implementation', killed.signal === 'SIGKILL' && !before.completed.includes('implement'));
  h.check(
    'Implementation commit survives interruption',
    (await fixture.git(before.worktree, 'log', '-1', '--format=%s')) === implementation.commit,
  );
  const resumed = await fixture.run(name, ['--resume']);
  const after = await fixture.state(name);
  const cursor = await readJson(join(fixture.runDir(name), 'script-cursor.json'));
  h.check(
    'Resume completes the same run',
    resumed.code === 0 && after.status === 'completed' && after.runId === before.runId,
    after.stalled?.reason ?? resumed.stderr,
  );
  h.check(
    'No duplicate implementation',
    cursor.implement === 1 && (await fixture.remoteHead(after.branch)) === interruptedHead,
  );
}
