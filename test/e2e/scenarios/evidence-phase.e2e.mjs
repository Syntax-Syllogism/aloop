import { fileURLToPath } from 'node:url';
import { phases } from '../harness.mjs';

export const name = 'evidence-phase';
export const description = 'Selects evidence, commits only its output, and adds the receipt to the published PR.';

export async function run(h) {
  const writer = fileURLToPath(new URL('../evidence-fixture.mjs', import.meta.url));
  const fixture = await h.fixture({
    config: {
      phases: phases.flatMap((phase) => (phase === 'address' ? [phase, 'evidence'] : [phase])),
      evidence: {
        dir: 'docs/evidence',
        scenarios: {
          'fixture-check': {
            description: 'Write a passing fixture receipt.',
            command: { argv: [process.execPath, writer] },
          },
        },
      },
    },
    script: {
      evidence: [{ plan: { selected: [{ name: 'fixture-check', reason: 'Exercise evidence.' }], skipped: [] } }],
    },
  });
  const result = await fixture.run(name);
  const state = await fixture.state(name);
  const { phases: entries } = await fixture.manifest(name);
  const evidence = entries.find(({ role, evidence }) => role === 'evidence' && evidence);
  const head = await fixture.git(state.worktree, 'rev-parse', 'HEAD');
  const paths = (await fixture.git(state.worktree, 'diff-tree', '--no-commit-id', '--name-only', '-r', head)).split(
    '\n',
  );
  h.check('Run completes', result.code === 0 && state.status === 'completed', state.stalled?.reason ?? result.stderr);
  h.check(
    'Selected scenario passed',
    evidence?.evidence?.outcome === 'passed' &&
      evidence.evidence.receipts.some(({ scenario, outcome }) => scenario === 'fixture-check' && outcome === 'passed'),
    evidence?.evidence?.reason,
  );
  h.check(
    'One evidence commit directly follows approval',
    evidence?.evidence?.committed === true &&
      evidence.outputSha === head &&
      (await fixture.git(state.worktree, 'rev-parse', 'HEAD^')) === evidence.inputSha &&
      (await fixture.git(state.worktree, 'log', '-1', '--format=%s')).startsWith('chore(evidence):'),
  );
  h.check(
    'Evidence commit only contains summaries under docs/evidence',
    paths.length === 1 && paths[0].startsWith('docs/evidence/') && paths[0].endsWith('summary.json'),
  );
  h.check(
    'Published PR body includes the evidence receipt',
    (await fixture.readGhLog()).some(
      ({ argv, body }) => argv[1] === 'create' && /## Evidence/.test(body) && /fixture-check/.test(body),
    ),
  );
}
