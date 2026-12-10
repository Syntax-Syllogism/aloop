import { readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadRunsDir } from './config.mjs';
import { latestEvidence } from './evidence.mjs';
import { GitFacade } from './git.mjs';
import { describeJudgeEntry, judgeOutcome } from './judge.mjs';
import { hashConfig, hashText } from './manifest.mjs';
import { computeAggregateMetrics, computeRunMetrics, readRunManifests } from './metrics.mjs';
import { formatNetworkStatus, formatUsageLimitStatus } from './network.mjs';
import { operationalContext, pathExists } from './operational-context.mjs';
import { interpolate, withOperatorNote } from './prompts.mjs';
import { formatEngineFailure } from './failure.mjs';
import { readLock } from './run-lock.mjs';
import { slugFor } from './state.mjs';

const PULL_REQUEST_URL = /https?:\/\/[^\s"'`<>]+(?:\/pull\/\d+|\/merge_requests\/\d+)[^\s"'`<>]*/i;

async function readJson(path, { optional = true } = {}) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') {
      if (optional) return null;
      throw new Error(`Unable to read ${path}: ${error.message}`, { cause: error });
    }
    if (error instanceof SyntaxError) throw new Error(`Invalid JSON in ${path}.`);
    throw error;
  }
}

// --- Metrics-oriented read API (runsDir based) -----------------------------

function runInfo(run) {
  return {
    ...run.summary,
    phase: run.summary.currentPhase,
    taskFile: run.state.taskFile ?? run.manifest.taskFile ?? null,
    manifest: run.manifest,
    metrics: computeRunMetrics(run.manifest),
  };
}

export async function resolveRunsDir(cwd, configPath) {
  const repoRoot = await new GitFacade(cwd).toplevel();
  const runsDir = await loadRunsDir(repoRoot, configPath ? resolve(cwd, configPath) : undefined);
  return { repoRoot, runsDir: resolve(repoRoot, runsDir) };
}

export async function getRunStatus(runsDir, name) {
  const info = runInfo(await requireRun(runsDir, name));
  return {
    name: info.name,
    runId: info.runId,
    status: info.status,
    phase: info.phase,
    phaseStartedAt: info.phaseStartedAt,
    branch: info.branch,
    startedAt: info.startedAt,
    updatedAt: info.updatedAt,
    prUrl: info.prUrl,
    ...(info.network ? { network: info.network } : {}),
    ...(info.usageLimit ? { usageLimit: info.usageLimit } : {}),
    ...(info.evidence ? { evidence: info.evidence } : {}),
    metrics: info.metrics,
  };
}

function inspectRunMetrics(info) {
  return {
    ...getRunStatusFields(info),
    phases: info.manifest.phases ?? [],
    metrics: info.metrics,
  };
}

function getRunStatusFields(info) {
  return {
    name: info.name,
    runId: info.runId,
    status: info.status,
    phase: info.phase,
    phaseStartedAt: info.phaseStartedAt,
    branch: info.branch,
    worktree: info.worktree,
    startedAt: info.startedAt,
    updatedAt: info.updatedAt,
    taskFile: info.taskFile,
    prUrl: info.prUrl,
    ...(info.network ? { network: info.network } : {}),
    ...(info.usageLimit ? { usageLimit: info.usageLimit } : {}),
    ...(info.evidence ? { evidence: info.evidence } : {}),
  };
}

export async function listRunStatuses(runsDir, { includeMetrics = false } = {}) {
  const runs = await readRuns(runsDir);
  return runs.map((run) => {
    const info = runInfo(run);
    return {
      ...getRunStatusFields(info),
      ...(includeMetrics ? { metrics: info.metrics } : {}),
    };
  });
}

export async function getAggregateMetrics(runsDir) {
  const manifests = await readRunManifests(runsDir);
  return computeAggregateMetrics(manifests.map(({ manifest }) => manifest));
}

function formatValue(value) {
  return value === null || value === undefined ? '?' : String(value);
}

function printJson(value) {
  console.log(JSON.stringify(value, null, 2));
}

function printRunTable(runs, includeMetrics) {
  if (!runs.length) {
    console.log('No runs found.');
    return;
  }
  console.log('NAME  STATUS  PHASE  BRANCH');
  for (const run of runs) {
    const metrics = includeMetrics
      ? `  duration=${run.metrics.total.durationMs}ms tokens=${formatValue(run.metrics.total.tokens)} cost=${formatValue(run.metrics.total.cost)}`
      : '';
    console.log(`${run.name}  ${run.status}  ${run.phase ?? '-'}  ${run.branch ?? '-'}${metrics}`);
  }
}

function printStatus(status) {
  console.log(`${status.name}: ${status.status}`);
  console.log(`phase: ${status.phase ?? '-'}`);
  console.log(`started: ${status.phaseStartedAt ?? '-'}`);
  console.log(`branch: ${status.branch ?? '-'}`);
  printNetwork(status.network);
  printUsageLimit(status.usageLimit);
  console.log(`duration: ${status.metrics.total.durationMs}ms`);
  console.log(`tokens: ${formatValue(status.metrics.total.tokens)}`);
  console.log(`cost: ${formatValue(status.metrics.total.cost)}`);
  console.log(`reviewer catch rate: ${formatValue(status.metrics.reviewer.catchRate)}`);
}

function printNetwork(network) {
  if (network) console.log(`network : ${formatNetworkStatus(network)}`);
}

function printUsageLimit(limit) {
  if (limit) console.log(`usage    : ${formatUsageLimitStatus(limit)}`);
}

function printAggregate(metrics) {
  console.log(`${metrics.runs} run${metrics.runs === 1 ? '' : 's'}`);
  console.log(`duration: ${metrics.total.durationMs}ms`);
  console.log(`tokens: ${formatValue(metrics.total.tokens)}`);
  console.log(`cost: ${formatValue(metrics.total.cost)}`);
  console.log(`convergence: ${formatValue(metrics.convergence.convergenceRate)}`);
  console.log(`reviewer catch rate: ${formatValue(metrics.reviewer.catchRate)}`);
}

function printInspection(result) {
  console.log(`${result.name}: ${result.status}`);
  printNetwork(result.network);
  printUsageLimit(result.usageLimit);
  for (const phase of result.phases) {
    console.log(`  ${phase.phase}  ${phase.status}  ${phase.durationMs ?? '?'}ms`);
  }
  printAggregate({
    runs: 1,
    total: result.metrics.total,
    convergence: result.metrics.convergence.roundsToConverge === null ? { convergenceRate: 0 } : { convergenceRate: 1 },
    reviewer: result.metrics.reviewer,
  });
}

// Metrics-focused command dispatch used by the aggregate `metrics` reporting
// and retained for programmatic callers. The operator CLI (bin/loop.mjs) owns
// the run/list/status/inspect/cancel/clean/doctor surface.
/** @deprecated Use the individual run operations. */
export async function runOperationalCommand(args) {
  const { runsDir } = await resolveRunsDir(args.cwd ?? process.cwd(), args.config);
  if (args.command === 'status') {
    if (!args.name) throw new Error('status requires a run name.');
    const result = await getRunStatus(runsDir, args.name);
    if (args.json) printJson(result);
    else printStatus(result);
    return result;
  }
  if (args.command === 'inspect') {
    if (!args.name) throw new Error('inspect requires a run name.');
    const result = inspectRunMetrics(runInfo(await requireRun(runsDir, args.name)));
    if (args.json) printJson(result);
    else printInspection(result);
    return result;
  }
  if (args.command === 'list') {
    const result = await listRunStatuses(runsDir, { includeMetrics: args.metrics });
    if (args.json) printJson(result);
    else printRunTable(result, args.metrics);
    return result;
  }
  if (args.command === 'metrics') {
    const result = await getAggregateMetrics(runsDir);
    if (args.json) printJson(result);
    else printAggregate(result);
    return result;
  }
  throw new Error(`Unknown command "${args.command}".`);
}

// --- Operational command API (cwd/config based, lock aware) ----------------

function latestEntry(entries, predicate = () => true) {
  return [...entries].reverse().find(predicate) ?? null;
}

function prUrl(value) {
  return typeof value === 'string' ? (value.match(PULL_REQUEST_URL)?.[0] ?? null) : null;
}

function canonicalPrUrl(state, manifest) {
  const phaseUrls = (manifest.phases ?? []).flatMap((phase) => [phase.prUrl, phase.pullRequest?.url]);
  return (
    [state.prUrl, state.pullRequest?.url, manifest.prUrl, manifest.pullRequest?.url, ...phaseUrls]
      .map(prUrl)
      .find(Boolean) ?? null
  );
}

function deriveStatus(data, manifest, lock) {
  if (lock.active) return 'running';
  if (data.status === 'running') return 'interrupted';
  if (data.status) return data.status;
  if (data.cancelledAt) return 'cancelled';
  const stalled = latestEntry(manifest.phases, (entry) => entry.status === 'stalled');
  if (stalled) return 'stalled';
  if (data.completed?.length) return 'completed';
  return 'unknown';
}

function deriveCurrentPhase(data, phases) {
  if (data.currentPhase) return data.currentPhase;
  // Older runs only expose the last finished phase through the manifest.
  return latestEntry(phases, (entry) => entry.status !== 'skipped')?.phase ?? null;
}

function deriveVerdict(data, phases) {
  const entry = latestEntry(phases, (candidate) => candidate.verdict);
  return entry?.verdict?.verdict ?? entry?.verdict ?? data.verdict ?? null;
}

function deriveGateStatus(phases) {
  return latestEntry(phases, (entry) => entry.role === 'gate' || entry.kind === 'gate')?.status ?? null;
}

function deriveJudge(phases) {
  const decision = latestEntry(phases, (entry) => entry.role === 'judge');
  if (!decision) return null;
  const override = latestEntry(
    phases,
    (entry) => entry.role === 'review-override' && entry.round === decision.round && entry.status === 'completed',
  );
  return {
    round: decision.round ?? null,
    status: decision.status ?? null,
    repeated: decision.decision?.repeated ?? null,
    matches: decision.decision?.matches ?? [],
    unmatched: decision.decision?.unmatched ?? [],
    matchSummary: decision.matchSummary ?? null,
    failure: decision.failure?.reason ?? null,
    skipped: decision.decision?.skipped ?? null,
    action: override?.reason === 'repeated-blockers' ? 'continue' : null,
  };
}

function deriveDecisions(phases) {
  return phases
    .filter((entry) => entry.role === 'judge' || (entry.role === 'review-override' && entry.status === 'completed'))
    .map((entry) => ({
      phase: entry.phase ?? null,
      round: entry.round ?? null,
      outcome: judgeOutcome(entry),
      message: describeJudgeEntry(entry),
    }));
}

function summarizeRun(slug, runDir, state, manifest, lock) {
  const phases = manifest.phases ?? [];
  const evidence = latestEvidence(phases);
  const evidenceEvents = phases
    .filter((entry) => entry.evidenceEvent)
    .map((entry) => ({
      type: entry.evidenceEvent,
      approvedSha: entry.inputSha,
      ...(entry.evidenceReceipt ? { receipt: entry.evidenceReceipt } : {}),
      ...(entry.evidence ? { evidence: entry.evidence } : {}),
    }));
  const stalled = state.stalled;
  const status = deriveStatus(state, { phases }, lock);
  return {
    name: state.name ?? manifest.name ?? slug,
    slug,
    runId: state.runId ?? null,
    status,
    branch: state.branch ?? manifest.branch ?? null,
    baseBranch: state.baseBranch ?? manifest.baseBranch ?? null,
    worktree: state.worktree ?? manifest.worktree ?? null,
    worktreeCreated: state.worktreeCreated ?? manifest.worktreeCreated ?? false,
    repoRoot: state.repoRoot ?? manifest.repoRoot ?? null,
    startedAt: state.startedAt ?? manifest.startedAt ?? null,
    updatedAt: state.updatedAt ?? manifest.updatedAt ?? null,
    currentPhase: deriveCurrentPhase(state, phases),
    phaseStartedAt: state.phaseStartedAt ?? null,
    verdict: deriveVerdict(state, phases),
    gateStatus: deriveGateStatus(phases),
    ...(state.network ? { network: state.network } : {}),
    ...(state.usageLimit ? { usageLimit: state.usageLimit } : {}),
    ...(evidence ? { evidence } : {}),
    ...(evidenceEvents.length ? { evidenceEvents } : {}),
    judge: deriveJudge(phases),
    decisions: deriveDecisions(phases),
    prUrl: canonicalPrUrl(state, manifest),
    stalled:
      status === 'stalled' && stalled
        ? {
            phase: stalled.phase ?? null,
            reason: typeof stalled.reason === 'string' ? stalled.reason.slice(0, 300) : '',
          }
        : null,
    // Why the latest stalled agent phase failed, when its engine recorded a cause.
    failureCause:
      status === 'stalled' ? formatEngineFailure(latestEntry(phases, (entry) => entry.status === 'stalled')) : null,
    runDir,
    lock: {
      present: lock.present,
      active: lock.active,
      pid: lock.owner?.pid ?? null,
      activeProcessPid: lock.activeProcess?.pid ?? null,
      activeProcessGroupId: lock.activeProcess?.processGroupId ?? null,
    },
  };
}

export async function readRun(runsDir, slug) {
  const runDir = join(runsDir, slug);
  const state = await readJson(join(runDir, 'state.json'), { optional: true });
  if (!state) return null;
  const manifest = (await readJson(join(runDir, 'manifest.json'), { optional: true })) ?? { phases: [] };
  const lock = await readLock(runDir);
  return {
    summary: summarizeRun(slug, runDir, state, manifest, lock),
    state,
    manifest,
    lock,
  };
}

async function readRuns(runsDir) {
  let entries;
  try {
    entries = await readdir(runsDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const runs = [];
  for (const entry of entries
    .filter((candidate) => candidate.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name))) {
    const run = await readRun(runsDir, entry.name);
    if (run) runs.push(run);
  }
  return runs.sort(({ summary: a }, { summary: b }) =>
    (b.updatedAt ?? b.startedAt ?? '').localeCompare(a.updatedAt ?? a.startedAt ?? ''),
  );
}

async function requireRun(runsDir, name) {
  const run = await readRun(runsDir, name);
  if (!run) throw new Error(`Run "${name}" was not found in ${runsDir}.`);
  return run;
}

export async function listRunsIn(runsDir) {
  return (await readRuns(runsDir)).map(({ summary }) => summary);
}

export async function listRuns(options = {}) {
  const { cwd = process.cwd(), configPath } = /** @type {any} */ (options);
  const context = await operationalContext(cwd, configPath);
  return listRunsIn(context.runsDir);
}

function watchEvent(type, repoRoot, run, at, from = null, to = null, extra = {}) {
  return {
    type,
    at: at.toISOString(),
    repo: repoRoot,
    name: run.name,
    from,
    to,
    status: run.status,
    currentPhase: run.currentPhase,
    phaseStartedAt: run.phaseStartedAt ?? null,
    verdict: run.verdict,
    gateStatus: run.gateStatus,
    branch: run.branch,
    prUrl: run.prUrl,
    ...(run.stalled ? { stalled: run.stalled } : {}),
    ...(run.network ? { network: run.network } : {}),
    ...(run.usageLimit ? { usageLimit: run.usageLimit } : {}),
    runDir: run.runDir,
    ...extra,
  };
}

// Judge decisions recorded since the previous poll, one event each, in
// manifest order. Entries are append-only, so a count is enough to diff.
function decisionEvents(repoRoot, run, at, seen) {
  return (run.decisions ?? [])
    .slice(seen)
    .map((decision) => watchEvent('decision', repoRoot, run, at, null, null, { decision }));
}

function evidenceEvents(repoRoot, run, at, seen) {
  return (run.evidenceEvents ?? [])
    .slice(seen)
    .map(({ type, ...details }) => watchEvent(type, repoRoot, run, at, null, null, details));
}

function* networkEvents(repoRoot, run, at, previous) {
  const network = run.network;
  if (!network) return;
  if (network.lostAt !== previous?.lostAt || network.phase !== previous?.phase || network.source !== previous?.source) {
    yield watchEvent('network-lost', repoRoot, run, at);
  }
  if (network.restoredAt && (network.restoredAt !== previous?.restoredAt || network.lostAt !== previous?.lostAt)) {
    yield watchEvent('network-restored', repoRoot, run, at);
  }
}

function* usageLimitEvents(repoRoot, run, at, previous) {
  const limit = run.usageLimit;
  if (limit && (limit.at !== previous?.at || limit.phase !== previous?.phase || limit.source !== previous?.source)) {
    yield watchEvent('usage-limit', repoRoot, run, at);
  }
}

/**
 * Poll persisted run state and yield compact events for net changes.
 * @param {{repos: string[], configPath?: string, names?: string[], intervalMs?: number,
 *   initial?: boolean, signal?: AbortSignal, now?: () => Date,
 *   sleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
 *   warn?: (message: string) => void}} options
 */
export async function* watchRuns(options) {
  const {
    repos,
    configPath,
    names = [],
    intervalMs = 15_000,
    initial = false,
    signal,
    now = () => new Date(),
    sleep = (ms, abortSignal) => delay(ms, undefined, { signal: abortSignal }),
    warn = (message) => console.error(message),
  } = options;
  const hasNameFilter = names.length > 0;
  const wanted = new Set(names.map((name) => slugFor(name)).filter(Boolean));
  const resolvedConfigPath = configPath ? resolve(configPath) : undefined;
  const contexts = [];
  const seenRoots = new Set();
  for (const repo of repos) {
    const context = await operationalContext(repo, resolvedConfigPath);
    if (seenRoots.has(context.repoRoot)) continue;
    seenRoots.add(context.repoRoot);
    contexts.push(context);
  }

  const previous = new Map();
  const initializedRoots = new Set();
  while (!signal?.aborted) {
    for (const context of contexts) {
      let runs;
      try {
        runs = await listRunsIn(context.runsDir);
      } catch (error) {
        warn(`aloop watch: could not read runs in ${context.repoRoot}: ${error.message}`);
        continue;
      }
      const current = new Map(
        runs
          .filter((run) => !hasNameFilter || wanted.has(run.slug))
          .map((run) => [`${context.repoRoot}\0${run.slug}`, run]),
      );
      const priorForRepo = new Map([...previous].filter(([key]) => key.startsWith(`${context.repoRoot}\0`)));
      const at = now();

      for (const [key, run] of current) {
        const prior = previous.get(key);
        if (!prior) {
          if (!initializedRoots.has(context.repoRoot)) {
            if (initial) yield watchEvent('snapshot', context.repoRoot, run, at);
          } else {
            yield watchEvent('appeared', context.repoRoot, run, at);
            yield* decisionEvents(context.repoRoot, run, at, 0);
            yield* evidenceEvents(context.repoRoot, run, at, 0);
            yield* networkEvents(context.repoRoot, run, at);
            yield* usageLimitEvents(context.repoRoot, run, at);
          }
          continue;
        }
        if (prior.status !== run.status) {
          yield watchEvent('status', context.repoRoot, run, at, prior.status, run.status);
        } else if (prior.currentPhase !== run.currentPhase) {
          yield watchEvent('phase', context.repoRoot, run, at, prior.currentPhase, run.currentPhase);
        }
        yield* decisionEvents(context.repoRoot, run, at, prior.decisions?.length ?? 0);
        yield* evidenceEvents(context.repoRoot, run, at, prior.evidenceEvents?.length ?? 0);
        yield* networkEvents(context.repoRoot, run, at, prior.network);
        yield* usageLimitEvents(context.repoRoot, run, at, prior.usageLimit);
      }
      if (initializedRoots.has(context.repoRoot)) {
        for (const [key, run] of priorForRepo) {
          if (!current.has(key)) yield watchEvent('removed', context.repoRoot, run, at);
        }
      }
      for (const [key, run] of current) previous.set(key, run);
      for (const key of priorForRepo.keys()) if (!current.has(key)) previous.delete(key);
      initializedRoots.add(context.repoRoot);
    }
    try {
      await sleep(intervalMs, signal);
    } catch (error) {
      if (error.name === 'AbortError' || signal?.aborted) return;
      throw error;
    }
  }
}

export async function getRun(name, options = {}) {
  const { cwd = process.cwd(), configPath } = /** @type {any} */ (options);
  const slug = slugFor(name);
  if (!slug) throw new Error('A run name is required.');
  const context = await operationalContext(cwd, configPath);
  const run = await readRun(context.runsDir, slug);
  if (!run) throw new Error(`Run "${name}" was not found in ${context.runsDir}.`);
  return run;
}

export async function inspectRun(name, options = {}) {
  const run = await getRun(name, options);
  return {
    ...run.summary,
    agentSettings: run.state.agentSettings ?? {},
    state: run.state,
    manifest: run.manifest,
    phases: run.manifest.phases ?? [],
  };
}

function replayPrompt(entry) {
  const input = entry.promptInput;
  if (!input) {
    return { status: 'unverifiable', reason: 'prompt inputs were not recorded' };
  }
  if (typeof input.templateBody !== 'string' || !input.variables || typeof input.variables !== 'object') {
    return { status: 'unverifiable', reason: 'prompt input is incomplete' };
  }
  try {
    const actualHash = hashText(
      input.wrappedPrompt ??
        (input.agentPrefix ?? '') +
          withOperatorNote(interpolate(input.templateBody, input.variables), input.operatorNote),
    );
    return {
      status: actualHash === entry.promptHash ? 'verified' : 'mismatch',
      template: input.template ?? null,
      expectedHash: entry.promptHash,
      actualHash,
    };
  } catch (error) {
    return { status: 'unverifiable', reason: error.message };
  }
}

async function recordedShaAvailability(repoRoot, baseSha) {
  if (!baseSha) return false;
  try {
    await new GitFacade(repoRoot).revParse(`${baseSha}^{commit}`);
    return true;
  } catch {
    return false;
  }
}

function replayTimeline(phases) {
  return phases.map((entry) => ({
    phase: entry.phase,
    kind: entry.kind ?? null,
    role: entry.role ?? null,
    round: entry.round ?? null,
    status: entry.status ?? 'completed',
    inputSha: entry.inputSha ?? null,
    outputSha: entry.outputSha ?? null,
    verdict: entry.verdict ?? null,
    gateReceipts: entry.gateReceipts ?? [],
    ...(entry.evidence ? { evidence: entry.evidence } : {}),
    prompt: entry.promptHash ? replayPrompt(entry) : null,
  }));
}

export async function replayRun(name, options = {}) {
  const run = await getRun(name, options);
  const repoRoot = run.summary.repoRoot ?? (await new GitFacade(options.cwd ?? process.cwd()).toplevel());
  const snapshot = await readJson(join(run.summary.runDir, 'snapshot.json'));
  const phases = run.manifest.phases ?? [];
  const divergences = [];
  const baseSha = snapshot?.baseSha ?? null;
  const baseShaAvailable = await recordedShaAvailability(repoRoot, baseSha);
  if (!snapshot) {
    divergences.push({ type: 'snapshot', message: 'snapshot.json is missing' });
  } else if (!baseShaAvailable) {
    divergences.push({ type: 'base-sha', message: `Recorded base SHA is unavailable: ${baseSha ?? '(missing)'}` });
  }
  const worktree = snapshot?.worktree ?? run.summary.worktree;
  const worktreeAvailable = worktree ? await pathExists(worktree) : false;
  if (!worktreeAvailable) {
    divergences.push({ type: 'worktree', message: `Recorded worktree is unavailable: ${worktree ?? '(missing)'}` });
  }
  if (snapshot?.resolvedConfig && snapshot.configHash && hashConfig(snapshot.resolvedConfig) !== snapshot.configHash) {
    divergences.push({ type: 'config', message: 'Snapshot resolvedConfig does not match its recorded configHash' });
  }
  for (const entry of phases) {
    if (snapshot?.configHash && entry.configHash && entry.configHash !== snapshot.configHash) {
      divergences.push({
        type: 'config',
        phase: entry.phase,
        message: `Phase configHash differs from snapshot: ${entry.phase}`,
      });
    }
  }
  const timeline = replayTimeline(phases);
  for (const entry of timeline) {
    if (entry.prompt?.status === 'mismatch') {
      divergences.push({ type: 'prompt-hash', phase: entry.phase, message: `Prompt hash mismatch: ${entry.phase}` });
    }
  }
  return {
    name: run.summary.name,
    runId: run.summary.runId,
    dryRun: true,
    baseSha: { value: baseSha, available: baseShaAvailable },
    worktree: { path: worktree ?? null, available: worktreeAvailable },
    config: snapshot ? { hash: snapshot.configHash ?? null, resolved: snapshot.resolvedConfig ?? null } : null,
    timeline,
    divergences,
  };
}
