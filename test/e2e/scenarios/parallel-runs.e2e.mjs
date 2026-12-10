import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { approval, implementation } from '../harness.mjs';

export const name = 'parallel-runs';
export const description = 'Allows one run to publish while another run reviews in the same repository.';

export async function run(h) {
  const reviewing = join(h.root, 'review-started');
  const published = join(h.root, 'other-run-finished');
  // Change refs while the other run is still reviewing.
  const fixture = await h.fixture({
    config: { timeoutMs: 120_000 },
    scripts: {
      slow: { review: [{ ...approval, started: reviewing, waitFor: published }] },
      fast: { implement: [{ ...implementation, waitFor: reviewing }] },
    },
  });
  const fast = fixture.run('fast').finally(() => writeFile(published, ''));
  const slow = fixture.run('slow');
  const results = await Promise.all([fast, slow]);
  const states = await Promise.all(['fast', 'slow'].map((runName) => fixture.state(runName)));
  h.check(
    'Both runs complete',
    results.every(({ code }) => code === 0) && states.every(({ status }) => status === 'completed'),
    states
      .map(({ stalled }, index) => stalled?.reason ?? results[index].stderr)
      .filter(Boolean)
      .join('\n'),
  );
  h.check(
    'Runs have distinct worktrees and branches',
    states[0].worktree !== states[1].worktree && states[0].branch !== states[1].branch,
  );
  h.check(
    'Both branches were published',
    (await fixture.readGhLog()).filter(({ argv }) => argv[1] === 'create').length === 2,
  );
}
