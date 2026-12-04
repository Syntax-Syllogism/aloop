import { blockingReview, finding, repair } from './repair-loop.e2e.mjs';

export const name = 'round-cap';
export const description = 'Persists a round-cap stall and still enforces approval when resuming from PR description.';

export async function run(h) {
  const fixture = await h.fixture({
    script: { review: [blockingReview, blockingReview], address: [repair] },
  });
  const result = await fixture.run(name, ['--task', 'Make greet.js return hello.', '--max-rounds', '2']);
  const before = await fixture.state(name);
  const status = await fixture.status(name);
  const { phases: entries } = await fixture.manifest(name);
  const reviews = entries.filter(({ role }) => role === 'verdict');
  h.check(
    'CLI reports a round-cap stall',
    result.code === 1 &&
      /round cap reached/i.test(result.stdout) &&
      before.status === 'stalled' &&
      /round cap reached/i.test(before.stalled?.reason),
  );
  h.check('Status reports stalled', status.code === 0 && /status\s*:\s*stalled/.test(status.stdout));
  h.check(
    'Two rounds preserve the unresolved verdict',
    reviews.length === 2 && reviews.at(-1)?.verdict?.blocking?.some(({ issue }) => issue === finding.issue),
  );

  const resumed = await fixture.run(name, ['--resume', '--from', 'pr-description']);
  const after = await fixture.state(name);
  h.check(
    'Resume completes PR description without rerunning review',
    after.completed.includes('pr-description') &&
      (await fixture.manifest(name)).phases.filter(({ role }) => role === 'verdict').length === 2,
    resumed.stderr,
  );
  h.check(
    'Publish still requires approval',
    resumed.code === 1 && after.status === 'stalled' && /no completed approval/.test(after.stalled?.reason),
  );
  h.check('No PR created', !(await fixture.readGhLog()).some(({ argv }) => argv[1] === 'create'));
}
