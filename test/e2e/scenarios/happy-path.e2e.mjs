export const name = 'happy-path';
export const description = 'Completes the default pipeline and publishes the gate-backed approval.';

export async function run(h) {
  const fixture = await h.fixture();
  const result = await fixture.run(name);
  const state = await fixture.state(name);
  const { phases: entries } = await fixture.manifest(name);
  const approved = entries.find((entry) => entry.verdict?.verdict === 'APPROVED')?.verdict.sha;
  h.check('CLI exits successfully', result.code === 0, result.stderr);
  h.check('Run completes', state.status === 'completed', state.stalled?.reason);
  h.check('Remote HEAD matches approval', approved && (await fixture.remoteHead(state.branch)) === approved);
  h.check('One PR is created', (await fixture.readGhLog()).filter(({ argv }) => argv[1] === 'create').length === 1);
  h.check(
    'Gate passed at the approved SHA',
    entries.some(
      (entry) =>
        entry.role === 'gate' &&
        entry.outputSha === approved &&
        entry.status === 'completed' &&
        entry.gateReceipts?.some(({ exitCode }) => exitCode === 0),
    ),
  );
}
