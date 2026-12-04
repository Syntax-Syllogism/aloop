import { approval } from '../harness.mjs';

export const name = 'repair-loop';
export const description = 'Repairs a blocking review finding and obtains round-two approval.';
export const finding = { file: 'greet.js', line: 1, issue: 'Add a greeting test.' };
export const blockingReview = { verdict: 'CHANGES_REQUESTED', blocking: [finding] };
export const repair = {
  write: { 'greet.test.js': 'require("node:assert/strict").equal(require("./greet.js")(), "hello");\n' },
  commit: 'test: cover greeting',
};

export async function run(h) {
  const fixture = await h.fixture({ script: { review: [blockingReview, approval], address: [repair] } });
  const result = await fixture.run(name);
  const state = await fixture.state(name);
  const { phases: entries } = await fixture.manifest(name);
  const reviews = entries.filter(({ role }) => role === 'verdict');
  h.check('Run completes', result.code === 0 && state.status === 'completed', state.stalled?.reason);
  h.check('Two review rounds completed', reviews.length === 2 && reviews[1]?.round === 2);
  h.check(
    'Address commits the fix',
    (await fixture.git(state.worktree, 'log', '--format=%s')).split('\n').includes(repair.commit),
  );
  h.check(
    'Final verdict approves HEAD',
    reviews.at(-1)?.verdict?.verdict === 'APPROVED' &&
      reviews.at(-1)?.verdict?.sha === (await fixture.git(state.worktree, 'rev-parse', 'HEAD')),
  );
}
