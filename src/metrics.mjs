import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { judgeOutcome } from './judge.mjs';

function entriesFrom(manifest) {
  if (Array.isArray(manifest)) return manifest;
  if (Array.isArray(manifest?.entries)) return manifest.entries;
  return Array.isArray(manifest?.phases) ? manifest.phases : [];
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function sumKnown(entries, field) {
  if (!entries.length || entries.some((entry) => finiteNumber(entry[field]) === null)) return null;
  return entries.reduce((total, entry) => total + entry[field], 0);
}

// The part of a total that engines did report. Never a stand-in for the total:
// read it with the usage coverage beside it.
function sumReported(values) {
  const known = values.filter((value) => finiteNumber(value) !== null);
  return known.length ? known.reduce((total, value) => total + value, 0) : null;
}

function reportedUsage(entries) {
  return {
    reportedTokens: sumReported(entries.map((entry) => entry.tokens)),
    reportedCost: sumReported(entries.map((entry) => entry.cost)),
  };
}

// Judge decisions and review overrides are bookkeeping for the review phase:
// exclude them from phase activity and usage; report them in judge metrics.
function isJudgeBookkeeping(entry) {
  return entry.role === 'judge' || entry.role === 'review-override';
}

export function isUsageApplicable(entry) {
  if (typeof entry.engineInvoked === 'boolean') return entry.engineInvoked;
  // Older runner manifests used a null engine for control records.
  return (
    entry.engine !== null &&
    !entry.budgetStall &&
    !entry.aggregate &&
    entry.status !== 'skipped' &&
    !['gate', 'publish'].includes(entry.kind) &&
    !['gate', 'publish', 'review-routing'].includes(entry.role) &&
    !isJudgeBookkeeping(entry)
  );
}

function usageCoverage(entries) {
  const applicableEntries = entries.filter(isUsageApplicable);
  const tokensReported = applicableEntries.filter((entry) => finiteNumber(entry.tokens) !== null).length;
  const costReported = applicableEntries.filter((entry) => finiteNumber(entry.cost) !== null).length;
  return {
    applicableEntries: applicableEntries.length,
    tokensReported,
    costReported,
    tokenCoverage: applicableEntries.length ? tokensReported / applicableEntries.length : null,
    costCoverage: applicableEntries.length ? costReported / applicableEntries.length : null,
  };
}

/**
 * A run or aggregate total for people, or else the reported part of it with its
 * coverage. Calls that reported nothing are never filled in.
 */
export function formatUsageTotal(total, field) {
  if (total[field] !== null && total[field] !== undefined) return String(total[field]);
  const { applicableEntries: calls, tokensReported, costReported } = total.usageCoverage;
  if (!calls) return '- (no engine calls)';
  const reported = total[field === 'tokens' ? 'reportedTokens' : 'reportedCost'];
  if (reported === null) return `unreported (0 of ${calls} calls)`;
  const count = field === 'tokens' ? tokensReported : costReported;
  const value = field === 'cost' ? Number(reported.toFixed(4)) : reported;
  // A run with no engine calls has no strict total, which leaves a sum across
  // runs unknown even though every call reported.
  if (count === calls) return String(value);
  return `${value} (partial: ${count} of ${calls} calls)`;
}

function roundFor(entry) {
  if (Number.isInteger(entry.round) && entry.round > 0) return entry.round;
  const artifact = (entry.artifacts ?? []).find((path) => /verdict-round-\d+\.json$/.test(path));
  const match = artifact?.match(/verdict-round-(\d+)\.json$/);
  return match ? Number(match[1]) : null;
}

function phaseSummary(name, entries) {
  entries = entries.filter((entry) => !isJudgeBookkeeping(entry));
  const attempts = entries.filter((entry) => entry.status !== 'skipped');
  const stalled = attempts.filter((entry) => entry.status === 'stalled').length;
  return {
    phase: name,
    entries: entries.length,
    attempts: attempts.length,
    completed: entries.filter((entry) => entry.status === 'completed').length,
    stalled,
    skipped: entries.filter((entry) => entry.status === 'skipped').length,
    stallRate: attempts.length ? stalled / attempts.length : 0,
    durationMs: attempts.reduce((total, entry) => total + (finiteNumber(entry.durationMs) ?? 0), 0),
    tokens: sumKnown(attempts.filter(isUsageApplicable), 'tokens'),
    cost: sumKnown(attempts.filter(isUsageApplicable), 'cost'),
    ...reportedUsage(attempts.filter(isUsageApplicable)),
    usageCoverage: usageCoverage(attempts),
  };
}

function usageTotals(entries) {
  const applicableEntries = entries.filter(isUsageApplicable);
  return {
    durationMs: entries.reduce((total, entry) => total + (finiteNumber(entry.durationMs) ?? 0), 0),
    tokens: sumKnown(applicableEntries, 'tokens'),
    cost: sumKnown(applicableEntries, 'cost'),
    ...reportedUsage(applicableEntries),
    usageCoverage: usageCoverage(entries),
  };
}

function reviewVerdicts(entries) {
  return entries.filter((entry) => entry.verdict && (!entry.reviewGroup || entry.aggregate));
}

function reviewerMetrics(entries) {
  const rounds = reviewVerdicts(entries).sort(
    (a, b) => (roundFor(a) ?? Number.MAX_SAFE_INTEGER) - (roundFor(b) ?? Number.MAX_SAFE_INTEGER),
  );
  const approvals = rounds.filter((entry) => entry.verdict.verdict === 'APPROVED').length;
  const caught = rounds.filter((entry) => entry.verdict.verdict === 'CHANGES_REQUESTED').length;
  let findingsCleared = 0;
  let repairRounds = 0;
  for (let index = 0; index < rounds.length - 1; index += 1) {
    const before = rounds[index].verdict.blocking?.length ?? 0;
    const after = rounds[index + 1].verdict.blocking?.length ?? 0;
    if (before > 0) {
      repairRounds += 1;
      findingsCleared += Math.max(0, before - after);
    }
  }
  return {
    rounds: rounds.length,
    approvals,
    changesRequested: caught,
    catchRate: rounds.length ? caught / rounds.length : null,
    findingsCleared,
    repairRounds,
    findingsClearedPerRound: repairRounds ? findingsCleared / repairRounds : null,
  };
}

function convergenceMetrics(entries, reviewer) {
  const reviews = reviewVerdicts(entries);
  const reviewRounds = reviews.map(roundFor).filter((round) => round !== null);
  const approval =
    reviews
      .filter((entry) => entry.verdict?.verdict === 'APPROVED')
      .map(roundFor)
      .filter((round) => round !== null)
      .sort((a, b) => a - b)[0] ?? null;
  const distribution = {};
  if (approval !== null) distribution[approval] = 1;
  return {
    roundsToConverge: approval,
    roundsToApproval: approval,
    roundsObserved: reviewRounds.length || reviewer.rounds,
    approved: approval !== null,
    roundsToApprovalDistribution: distribution,
  };
}

// Stall reasons the repeated-blocker judge owns, derived from its manifest
// entries: the runner marks a judge entry `stalled` when its decision (or its
// failure, which fails closed) stops the review loop.
function judgeMetrics(entries) {
  const decisions = entries.filter((entry) => entry.role === 'judge');
  const stalls = decisions.filter((entry) => entry.status === 'stalled').map(judgeOutcome);
  return {
    decisions: decisions.length,
    repeatedBlockerStalls: stalls.filter((outcome) => outcome === 'repeated').length,
    failedClosedStalls: stalls.filter((outcome) => outcome === 'failed-closed').length,
    reviewOverrides: entries.filter((entry) => entry.role === 'review-override' && entry.status === 'completed').length,
  };
}

/** Compute run-level cost, convergence, and reviewer metrics from one manifest. */
export function computeRunMetrics(manifest) {
  const entries = entriesFrom(manifest);
  const activity = entries.filter((entry) => !entry.aggregate && entry.role !== 'review-routing');
  const names = [...new Set(activity.map((entry) => entry.phase).filter(Boolean))];
  const phases = Object.fromEntries(
    names.map((name) => [
      name,
      phaseSummary(
        name,
        activity.filter((entry) => entry.phase === name),
      ),
    ]),
  );
  const totalEntries = activity.filter((entry) => entry.status !== 'skipped' && !isJudgeBookkeeping(entry));
  const total = usageTotals(totalEntries);
  const reviewer = reviewerMetrics(entries);
  return {
    total,
    phases,
    phaseMetrics: phases,
    convergence: convergenceMetrics(entries, reviewer),
    reviewer,
    judge: judgeMetrics(entries),
    stalled: names.filter((name) => phases[name].stalled > 0),
  };
}

function aggregatePhase(name, summaries) {
  const attempts = summaries.reduce((total, summary) => total + summary.attempts, 0);
  const stalled = summaries.reduce((total, summary) => total + summary.stalled, 0);
  return {
    phase: name,
    entries: summaries.reduce((total, summary) => total + summary.entries, 0),
    attempts,
    completed: summaries.reduce((total, summary) => total + summary.completed, 0),
    stalled,
    skipped: summaries.reduce((total, summary) => total + summary.skipped, 0),
    stallRate: attempts ? stalled / attempts : 0,
    durationMs: summaries.reduce((total, summary) => total + summary.durationMs, 0),
    tokens: summaries.every((summary) => summary.tokens !== null)
      ? summaries.reduce((total, summary) => total + summary.tokens, 0)
      : null,
    cost: summaries.every((summary) => summary.cost !== null)
      ? summaries.reduce((total, summary) => total + summary.cost, 0)
      : null,
    reportedTokens: sumReported(summaries.map((summary) => summary.reportedTokens)),
    reportedCost: sumReported(summaries.map((summary) => summary.reportedCost)),
    usageCoverage: aggregateUsageCoverage(summaries),
  };
}

function aggregateUsageCoverage(summaries) {
  const coverage = summaries.reduce(
    (totals, { usageCoverage: part }) => ({
      applicableEntries: totals.applicableEntries + part.applicableEntries,
      tokensReported: totals.tokensReported + part.tokensReported,
      costReported: totals.costReported + part.costReported,
    }),
    { applicableEntries: 0, tokensReported: 0, costReported: 0 },
  );
  return {
    ...coverage,
    tokenCoverage: coverage.applicableEntries ? coverage.tokensReported / coverage.applicableEntries : null,
    costCoverage: coverage.applicableEntries ? coverage.costReported / coverage.applicableEntries : null,
  };
}

/** Compute cross-run aggregates from manifest objects or raw phase arrays. */
export function computeAggregateMetrics(manifests) {
  const runMetrics = manifests.map((manifest) => computeRunMetrics(manifest));
  const phaseNames = [...new Set(runMetrics.flatMap((metrics) => Object.keys(metrics.phases)))];
  const phases = Object.fromEntries(
    phaseNames.map((name) => [
      name,
      aggregatePhase(name, runMetrics.map((metrics) => metrics.phases[name]).filter(Boolean)),
    ]),
  );
  const converged = runMetrics.filter((metrics) => metrics.convergence.roundsToConverge !== null);
  const distribution = {};
  for (const metrics of converged) {
    const round = metrics.convergence.roundsToConverge;
    distribution[round] = (distribution[round] ?? 0) + 1;
  }
  const reviewer = {
    rounds: runMetrics.reduce((total, metrics) => total + metrics.reviewer.rounds, 0),
    approvals: runMetrics.reduce((total, metrics) => total + metrics.reviewer.approvals, 0),
    changesRequested: runMetrics.reduce((total, metrics) => total + metrics.reviewer.changesRequested, 0),
    findingsCleared: runMetrics.reduce((total, metrics) => total + metrics.reviewer.findingsCleared, 0),
    repairRounds: runMetrics.reduce((total, metrics) => total + metrics.reviewer.repairRounds, 0),
  };
  reviewer.catchRate = reviewer.rounds ? reviewer.changesRequested / reviewer.rounds : null;
  reviewer.findingsClearedPerRound = reviewer.repairRounds ? reviewer.findingsCleared / reviewer.repairRounds : null;
  const judge = Object.fromEntries(
    ['decisions', 'repeatedBlockerStalls', 'failedClosedStalls', 'reviewOverrides'].map((field) => [
      field,
      runMetrics.reduce((total, metrics) => total + metrics.judge[field], 0),
    ]),
  );
  return {
    runs: runMetrics.length,
    total: {
      durationMs: runMetrics.reduce((total, metrics) => total + metrics.total.durationMs, 0),
      tokens: runMetrics.every((metrics) => metrics.total.tokens !== null)
        ? runMetrics.reduce((total, metrics) => total + metrics.total.tokens, 0)
        : null,
      cost: runMetrics.every((metrics) => metrics.total.cost !== null)
        ? runMetrics.reduce((total, metrics) => total + metrics.total.cost, 0)
        : null,
      reportedTokens: sumReported(runMetrics.map((metrics) => metrics.total.reportedTokens)),
      reportedCost: sumReported(runMetrics.map((metrics) => metrics.total.reportedCost)),
      usageCoverage: aggregateUsageCoverage(runMetrics.map((metrics) => metrics.total)),
    },
    phases,
    phaseMetrics: phases,
    convergence: {
      runs: runMetrics.length,
      converged: converged.length,
      stalled: runMetrics.length - converged.length,
      convergenceRate: runMetrics.length ? converged.length / runMetrics.length : null,
      roundsToApprovalDistribution: distribution,
      roundsToConvergeDistribution: distribution,
      averageRoundsToConverge: converged.length
        ? converged.reduce((total, metrics) => total + metrics.convergence.roundsToConverge, 0) / converged.length
        : null,
    },
    reviewer,
    judge,
    runMetrics,
  };
}

export async function readRunManifest(runDir) {
  try {
    return JSON.parse(await readFile(join(runDir, 'manifest.json'), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`Unable to read manifest in ${runDir}: ${error.message}`, { cause: error });
  }
}

export async function readRunManifests(runsDir) {
  let directories;
  try {
    directories = await readdir(runsDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const runs = [];
  for (const directory of directories
    .filter((entry) => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name))) {
    const manifest = await readRunManifest(join(runsDir, directory.name));
    if (manifest) runs.push({ name: directory.name, manifest });
  }
  return runs;
}
