import { description as prDescription } from '../harness.mjs';

export const name = 'publish-attestation';
export const description = 'Rejects an extra commit made after approval before pushing or creating a PR.';

export async function run(h) {
  const fixture = await h.fixture({ script: { 'pr-description': [{ exit: 1 }, prDescription] } });
  await fixture.run(name);
  const before = await fixture.state(name);
  const { phases: entries } = await fixture.manifest(name);
  const approved = entries.find((entry) => entry.verdict?.verdict === 'APPROVED')?.verdict.sha;
  h.check(
    'Approved run stops before publish',
    before.status === 'stalled' && approved === (await fixture.git(before.worktree, 'rev-parse', 'HEAD')),
  );
  await fixture.git(before.worktree, 'commit', '--allow-empty', '-m', 'chore: commit after approval');
  const resumed = await fixture.run(name, ['--resume', '--from', 'pr-description']);
  const after = await fixture.state(name);
  h.check(
    'Publish rejects changed HEAD',
    resumed.code === 1 &&
      after.status === 'stalled' &&
      /does not match the approved review SHA/.test(after.stalled?.reason),
    after.stalled?.reason ?? resumed.stderr,
  );
  h.check(
    'No branch pushed',
    (await fixture.git(fixture.cwd, 'ls-remote', 'origin', `refs/heads/${after.branch}`)) === '',
  );
  h.check('No PR created', !(await fixture.readGhLog()).some(({ argv }) => argv[1] === 'create'));
}
