// Sample configuration for unattended maintenance runs (coverage gaps, slow or
// flaky tests, dead code). Adjust branches, engines, and the gate to your repo.
export default {
  baseBranch: 'main',
  branchPrefix: 'maint/',
  remote: 'origin',
  engines: {
    // Try each engine in turn when one hits a quota or an outage.
    default: [
      { name: 'opencode', model: 'opencode/big-pickle' },
      { name: 'codex', effort: 'medium' },
    ],
    review: { name: 'claude', effort: 'high' },
    'pr-description': { name: 'claude', model: 'claude-haiku-5-5' },
  },
  phases: ['implement', 'gate', 'review', 'address', 'pr-description', 'publish'],
  gate: ['npm test'],
  maxRounds: 2,
  timeoutMs: 30 * 60 * 1000,
};
