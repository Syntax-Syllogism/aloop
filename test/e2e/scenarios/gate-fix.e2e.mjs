import { implementation, phases } from '../harness.mjs';

export const name = 'gate-fix';
export const description = 'Repairs a failed gate before review and records the passing receipt.';

export async function run(h) {
  const fixture = await h.fixture({
    config: {
      phases: phases.map((phase) =>
        phase === 'gate'
          ? {
              name: 'gate',
              maxRounds: 2,
              repair: [
                {
                  name: 'fix-gate',
                  kind: 'agent',
                  role: 'repair',
                  prompt: 'fix-gate',
                  permissions: ['write-worktree'],
                  postconditions: ['clean-tree', 'head-advanced'],
                },
              ],
            }
          : phase,
      ),
    },
    script: {
      implement: [{ write: { 'greet.js': "module.exports = () => 'goodbye';\n" }, commit: 'feat: greet incorrectly' }],
      'fix-gate': [{ ...implementation, commit: 'fix: return the expected greeting' }],
    },
  });
  const result = await fixture.run(name);
  const state = await fixture.state(name);
  const { phases: entries } = await fixture.manifest(name);
  const head = await fixture.git(state.worktree, 'rev-parse', 'HEAD');
  h.check('Run completes', result.code === 0 && state.status === 'completed', state.stalled?.reason);
  h.check(
    'Initial gate failure is recorded',
    entries.some((entry) => entry.role === 'gate' && entry.gateReceipts?.some(({ exitCode }) => exitCode === 1)),
  );
  h.check(
    'Gate repair completed once',
    entries.filter(({ phase, status }) => phase === 'fix-gate' && status === 'completed').length === 1,
  );
  h.check(
    'Passing gate receipt attests the repaired HEAD',
    entries.some(
      (entry) =>
        entry.role === 'gate' &&
        entry.outputSha === head &&
        entry.status === 'completed' &&
        entry.gateReceipts?.some(({ exitCode }) => exitCode === 0),
    ),
  );
}
