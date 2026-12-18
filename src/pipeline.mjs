/** @typedef {import('./types.js').Config} Config */
/** @typedef {import('./types.js').Operations} Operations */
/** @typedef {import('./types.js').Summary} Summary */
/** @typedef {import('./types.js').Engine} Engine */

import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createLogWriter } from './log-writer.mjs';
import packageJson from '../package.json' with { type: 'json' };
import {
  adapterFor,
  engineChain,
  engineKey,
  permissionLevel,
  PERMISSIONS,
  passthroughRenderer,
  resolvePhaseAgent,
  validateAgent,
} from './adapters.mjs';
import { agentDiagnostic, agentPhases, diagnoseAgents, inlineAgentPrompt, resolveAgentDefinition } from './agents.mjs';
import { commandInvocation, runCommand } from './command.mjs';
import { formatCommands, loadConfig, normalizeCommandEntry, normalizeCommandList } from './config.mjs';
import {
  cleanupEvidenceDirectory,
  evidenceMarkdown,
  evidenceWorktreePaths,
  executeEvidence,
  inspectEvidenceCommit,
  latestEvidence,
  normalizeEvidencePlan,
} from './evidence.mjs';
import { autoModeUncheckedOnly, buildEngineFailure } from './failure.mjs';
import { classifyRefChanges, GitFacade } from './git.mjs';
import {
  hermeticEnvironment,
  hermeticInvocation,
  hermeticRuntimes,
  hermeticSnapshot,
  runPhaseCommand,
} from './hermetic.mjs';
import { canonicalizeConfig, hashConfig, hashText } from './manifest.mjs';
import { computeRunMetrics } from './metrics.mjs';
import { latestApprovedReview, recordedEvidenceCommit } from './policy.mjs';
import { publish } from './publish.mjs';
import { renderPrompt, resolvePresetPromptDir, withOperatorNote } from './prompts.mjs';
import {
  banner,
  describeAgent,
  ensureConfirmationAvailable,
  log,
  openTerminalInput,
  report,
  getProgressOutput,
  resetRenderer,
  setRenderer,
  writeOutput,
} from './reporter.mjs';
import { RunState, slugFor } from './state.mjs';
import { runPhases } from './runner.mjs';
import { createQuietRenderer, resolveQuiet } from './quiet.mjs';
import { createNetworkMonitor } from './network.mjs';
import { createTuiRenderer, tuiEnabled } from './tui.mjs';
import { formatFindings } from './verdict.mjs';
import { assertCleanCheckout, planWorktree, resumedWorktree, samePath, setupWorktree } from './worktree.mjs';

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function buildTaskContext({ task, taskFile }) {
  if (task && taskFile) {
    return `Your task:\n\n${task}\n\nFull details in \`${taskFile}\`.`;
  }
  if (task) {
    return `Your task:\n\n${task}`;
  }
  if (taskFile) {
    return `Your task is described in \`${taskFile}\`.`;
  }
  return '';
}

function overrideSavedEngines(agentSettings, { engine, model, effort }, customAdapters) {
  // Switching engine drops the saved model/effort: they are vendor-specific and
  // meaningless to the new engine (see the --engine override above). --model and
  // --effort set them explicitly for the new engine; without them each phase
  // falls back to the target engine's default. validateAgent rejects an effort
  // the target engine cannot honor.
  const target = validateAgent(
    { name: engine, ...(model ? { model } : {}), ...(effort ? { effort } : {}) },
    customAdapters,
  );
  const overrides = {};
  const overriddenSettings = Object.fromEntries(
    Object.entries(agentSettings).map(([phaseName, agent]) => {
      if (agent.name === target.name && agent.model === target.model && agent.effort === target.effort) {
        // The override names one engine; a saved fallback chain does not survive it.
        if (!agent.fallbacks) return [phaseName, agent];
        const { fallbacks, ...primary } = agent;
        overrides[phaseName] = { from: agent, to: primary };
        return [phaseName, primary];
      }
      const overridden = { ...target, ...(agent.name === target.name && agent.agent ? { agent: agent.agent } : {}) };
      overrides[phaseName] = { from: agent, to: overridden };
      return [phaseName, overridden];
    }),
  );
  return { agentSettings: overriddenSettings, overrides };
}

/**
 * A name-less phase entry inherits its engine from its base (default, or the
 * review engine for specialized reviewers). When --engine moves that base to a
 * different engine, the entry's model/effort were written for the old engine
 * and are dropped for the same reason --engine drops them from default.
 * @param {Config} config @param {Engine} previousDefault
 */
function dropStalePhaseEngineSettings(config, previousDefault) {
  const baseName = (engines, phase) => {
    const group = phase.reviewGroup ? engines[phase.reviewGroup] : null;
    return (typeof group === 'string' ? group : group?.name) ?? engines.default.name;
  };
  const previousEngines = { ...config.engines, default: previousDefault };
  const phases = config.resolvedPhases.flatMap((phase) => [phase, ...(phase.reviewers ?? []), ...(phase.repair ?? [])]);
  for (const phase of phases) {
    const entry = config.engines[phase.name];
    if (!entry || typeof entry === 'string' || entry.name || !(entry.model || entry.effort || entry.agent)) continue;
    const from = baseName(previousEngines, phase);
    const to = baseName(config.engines, phase);
    if (from === to) continue;
    const dropped = [
      entry.model && `model=${entry.model}`,
      entry.effort && `effort=${entry.effort}`,
      entry.agent && `agent=${entry.agent}`,
    ].filter(Boolean);
    config.engines[phase.name] = {};
    log(`engines.${phase.name}: dropped ${dropped.join(' ')} (configured for ${from}; this run uses ${to})`);
  }
}

function logAgentSettings(agentSettings) {
  const settings = Object.entries(agentSettings);
  if (!settings.length) return;
  const width = Math.max(...settings.map(([phaseName]) => phaseName.length));
  settings.forEach(([phaseName, agent], index) => {
    const fallbacks = agent.fallbacks?.length ? ` → ${agent.fallbacks.map(describeAgent).join(' → ')}` : '';
    log(
      `${index === 0 ? 'engines   :' : '           '} ${phaseName.padEnd(width)}  ${describeAgent(agent)}${fallbacks}`,
    );
  });
}

function logJudge(judge) {
  if (!judge) {
    log('judge     : disabled');
    return;
  }
  const transport = judge.baseUrl ? 'http' : typeof judge.judge === 'function' ? 'function' : 'command';
  log(`judge     : ${judge.name ?? '(unnamed)'} kind=${judge.kind} transport=${transport} on-repeat=${judge.onRepeat}`);
}

function configOverrideRecord(config, path) {
  const { resolvedPhases, ...values } = config;
  return {
    at: new Date().toISOString(),
    path,
    values,
  };
}

async function resolveOperatorNote(args, cwd) {
  const text = args.note ?? (args.noteFile ? await readFile(resolve(cwd, args.noteFile), 'utf8') : null);
  if (text !== null && !text.trim()) {
    throw new Error('--note and --note-file must contain non-whitespace text.');
  }
  return text === null ? null : { text };
}

async function fileExists(path) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function createSourceSnapshot(ctx) {
  const temporaryRoot = await mkdtemp(join(tmpdir(), 'aloop-source-'));
  const snapshot = join(temporaryRoot, 'repo');
  try {
    await runCommand('git', ['clone', '--no-hardlinks', '--no-local', ctx.worktree, snapshot], {
      cwd: temporaryRoot,
      timeoutMs: ctx.config.timeoutMs,
    });
    const snapshotGit = new GitFacade(snapshot);
    if (!(await snapshotGit.localBranchExists(ctx.baseBranch))) {
      await snapshotGit.run(['branch', ctx.baseBranch, await ctx.git.revParse(ctx.baseBranch)]);
    }
    await snapshotGit.run(['remote', 'remove', 'origin']);
    return {
      path: snapshot,
      cleanup: () => rm(temporaryRoot, { recursive: true, force: true }),
    };
  } catch (error) {
    await rm(temporaryRoot, { recursive: true, force: true });
    throw error;
  }
}

async function tee(path, text) {
  await appendFile(path, text);
}

function networkError(ctx, phase, error) {
  const reason = ctx.network.failure(phase, ctx.state.data.phaseStartedAt);
  if (!reason) return error;
  return Object.assign(new Error(reason, { cause: error }), {
    ...error,
    networkStall: { phase, reason },
  });
}

function phaseInvocation(phase, ctx, { command, args, cwd, mounts }) {
  if (!phase.hermetic) {
    return { command, args, env: undefined, policy: { mode: 'host' } };
  }
  return hermeticInvocation({
    settings: phase.hermetic,
    command,
    args,
    cwd,
    mounts: [
      ...mounts,
      ...(ctx.dryRun
        ? []
        : [
            { path: ctx.activeProcessPath, mode: 'ro' },
            { path: ctx.state.lockPath, mode: 'ro' },
          ]),
    ],
  });
}

function gitMetadataDirs(ctx) {
  if (!ctx.gitCommonDir) return [];
  const relativePath = relative(ctx.worktree, ctx.gitCommonDir);
  const isInsideWorktree = relativePath === '' || (!relativePath.startsWith('..') && !isAbsolute(relativePath));
  return isInsideWorktree ? [] : [ctx.gitCommonDir];
}

// Directories the agent CLI is told it may write. Unlike gitMetadataDirs, this
// always includes the Git common dir, even when it sits inside the checkout
// (no-worktree mode): Codex's workspace-write sandbox keeps `.git` read-only
// unless it is granted explicitly. Container mounts keep using ctx.addDirs.
function agentAddDirs(ctx) {
  return [...new Set([...ctx.addDirs, ...(ctx.gitCommonDir ? [ctx.gitCommonDir] : [])])];
}

function gitMetadataMount(ctx, mode) {
  return gitMetadataDirs(ctx).map((path) => ({ path, mode }));
}

function manifestRole(phase) {
  if (phase.verdict) return 'verdict';
  if (phase.kind === 'gate') return 'gate';
  if (phase.kind === 'evidence') return 'evidence';
  if (phase.kind === 'publish') return 'publish';
  if (phase.role === 'repair') return 'repair';
  return 'agent';
}

function engineRecord(agent) {
  if (!agent) return null;
  return {
    name: agent.name,
    ...(agent.model ? { model: agent.model } : {}),
    ...(agent.effort ? { effort: agent.effort } : {}),
    ...(agent.agent ? { agent: agent.agent } : {}),
  };
}

function commitMessageForRunner(phase) {
  return `chore(${phase.name}): commit successful agent changes`;
}

function isCommitProducingPhase(phase) {
  return phase.postconditions?.includes('head-advanced') || phase.postconditions?.includes('head-advanced-or-rebuttal');
}

/** @returns {import('./types.js').ManifestEntry} */
function manifestEntry(phase, ctx, values = {}) {
  return {
    phase: phase.name,
    kind: phase.kind,
    role: manifestRole(phase),
    inputSha: null,
    outputSha: null,
    promptHash: null,
    configHash: ctx.configHash,
    artifacts: [],
    gateReceipts: [],
    engine: null,
    engineInvoked: false,
    status: 'completed',
    durationMs: 0,
    ...values,
  };
}

function budgetUsage(ctx) {
  const total = computeRunMetrics(ctx.state.manifest).total;
  const startedAt = Date.parse(ctx.state.data.startedAt);
  const hasUsageEntries = total.usageCoverage.applicableEntries > 0;
  return {
    tokens: total.tokens ?? (hasUsageEntries ? null : 0),
    usd: total.cost ?? (hasUsageEntries ? null : 0),
    wallClockMs: Number.isFinite(startedAt) ? Math.max(0, Date.now() - startedAt) : null,
  };
}

function budgetWarning(ctx, field, message) {
  if (ctx.budgetWarnings.has(field)) return;
  ctx.budgetWarnings.add(field);
  log(`  warning: ${message}`);
}

function budgetStatus(ctx) {
  if (ctx.dryRun) return null;
  const budget = ctx.config.budget;
  if (!budget || !Object.keys(budget).length) return null;

  const usage = budgetUsage(ctx);
  const checks = [
    ['tokens', 'tokens', 'token usage is unavailable; the token budget cannot be enforced.'],
    ['usd', 'usd', 'cost usage is unavailable; the dollar budget cannot be enforced.'],
    ['wallClockMs', 'wallClockMs', 'the run start time is unavailable; the wall-clock budget cannot be enforced.'],
  ];
  for (const [field, label, warning] of checks) {
    if (budget[field] === undefined) continue;
    if (usage[field] === null) {
      budgetWarning(ctx, field, warning);
      continue;
    }
    if (usage[field] >= budget[field]) {
      return {
        reason: `budget exhausted: ${label}`,
        output: `${label} usage ${usage[field]} reached the configured limit ${budget[field]}.`,
        usage: usage[field],
        limit: budget[field],
      };
    }
  }
  return null;
}

function logBudgetStall(budget) {
  log(`  ${budget.reason}; ${budget.output}`);
}

async function recordBudgetStall(ctx, phase, budget) {
  logBudgetStall(budget);
  await recordManifest(
    ctx,
    manifestEntry(phase, ctx, {
      status: 'stalled',
      budgetStall: true,
      failure: { reason: budget.reason, usage: budget.usage, limit: budget.limit },
    }),
  );
  return { phase: phase.name, reason: budget.reason, output: budget.output };
}

async function markBudgetExhaustedComplete(state, phase, details = {}) {
  await state.markComplete(phase.name, { ...details, budgetExhausted: true });
}

async function recordManifest(ctx, entry) {
  if (ctx.dryRun) return;
  ctx.state.manifest.append(entry);
  await ctx.state.save();
}

async function markStalledManifest(ctx, phase, result, startIndex) {
  const stalledPhase = result.stalledPhase ?? phase.name;
  const entry = ctx.state.manifest.entries.slice(startIndex).findLast((candidate) => candidate.phase === stalledPhase);
  if (entry) {
    entry.status = 'stalled';
    await ctx.state.save();
    return;
  }
  await recordManifest(ctx, manifestEntry(phase, ctx, { status: 'stalled' }));
}

async function runGate(phase, ctx) {
  const commands = phase.commands ?? ctx.config.gate;
  const normalizedCommands = commands.map((entry, index) =>
    normalizeCommandEntry(entry, { label: `phases.${phase.name}.gate`, index }),
  );
  const logFile = ctx.state.logPath(phase.name);
  await tee(logFile, '');
  const started = performance.now();
  const gateReceipts = [];
  const execution = phaseInvocation(phase, ctx, {
    command: ctx.config.shell ?? 'sh',
    args: ['-c', normalizedCommands.map((entry) => entry.display).join(' && ')],
    cwd: ctx.worktree,
    mounts: [{ path: ctx.worktree, mode: 'ro' }, { path: ctx.state.dir, mode: 'rw' }, ...gitMetadataMount(ctx, 'ro')],
  });
  for (const normalized of normalizedCommands) {
    const { display } = normalized;
    log(`  $ ${display}`);
    const commandStarted = performance.now();
    const network = ctx.network.observe(phase.name, 'gate', ctx.state.data.phaseStartedAt);
    const writer = createLogWriter(logFile);
    try {
      // Shell-form commands run through a shell on purpose: they are
      // user-authored strings that routinely need quoting, pipes, `&&`, and
      // env vars, and naive whitespace splitting mangles all four without
      // complaining. `argv`-form commands run directly, no shell involved.
      const invocation = commandInvocation(normalized, ctx.config.shell);
      const commandExecution = phaseInvocation(phase, ctx, {
        command: invocation.command,
        args: invocation.args,
        cwd: ctx.worktree,
        mounts: [
          { path: ctx.worktree, mode: 'ro' },
          { path: ctx.state.dir, mode: 'rw' },
          ...gitMetadataMount(ctx, 'ro'),
        ],
      });
      await runPhaseCommand(commandExecution, {
        cwd: commandExecution.policy.mode === 'host' ? ctx.worktree : undefined,
        timeoutMs: ctx.config.timeoutMs,
        activeProcessPath: ctx.activeProcessPath,
        onOutput: (text, stream) => {
          writeOutput(text);
          network.write(text, stream);
          writer.write(text);
        },
      });
      gateReceipts.push({ command: display, exitCode: 0, durationMs: Math.round(performance.now() - commandStarted) });
    } catch (error) {
      if (error.containerCleanupFailed) throw error;
      writer.write(`\n${error.output ?? error.message}\n`);
      gateReceipts.push({
        command: display,
        exitCode: typeof error.code === 'number' ? error.code : null,
        durationMs: Math.round(performance.now() - commandStarted),
      });
      return {
        ok: false,
        command: display,
        output: error.output ?? error.message,
        gateReceipts,
        durationMs: Math.round(performance.now() - started),
        execution: execution.policy,
      };
    } finally {
      try {
        await network.end();
      } finally {
        await writer.close();
      }
    }
  }
  return { ok: true, gateReceipts, durationMs: Math.round(performance.now() - started), execution: execution.policy };
}

async function selectEvidence(phase, ctx, variables, planPath, reusePlan) {
  const { scenarios } = ctx.config.evidence;
  const readPlan = async () =>
    normalizeEvidencePlan(JSON.parse(await readFile(planPath, 'utf8')), scenarios, (message) => log(`  ${message}`));
  if (reusePlan) {
    try {
      return await readPlan();
    } catch (error) {
      if (error.code !== 'ENOENT') log(`  saved evidence plan invalid: ${error.message}`);
    }
  }
  const range = `${ctx.baseBranch}...HEAD`;
  const [stat, diff, task] = await Promise.all([
    ctx.git.output(['diff', '--stat', range, '--']),
    ctx.git.output(['diff', '--no-ext-diff', range, '--']),
    variables.TASK_FILE ? readFile(variables.TASK_FILE, 'utf8') : (ctx.state.data.task ?? ''),
  ]);
  const shorten = (value, limit) => (value.length > limit ? `${value.slice(0, limit)}\n[truncated]` : value);
  const prompt = {
    ...variables,
    EVIDENCE_TASK: shorten(task, 24_000),
    EVIDENCE_GUIDANCE:
      task.match(/^## Evidence[ \t]*\r?\n([\s\S]*?)(?=^#{1,2}\s|(?![\s\S]))/m)?.[1]?.trim() || '(none)',
    EVIDENCE_CATALOG: JSON.stringify(
      Object.entries(scenarios).map(([name, { description }]) => ({ name, description })),
      null,
      2,
    ),
    EVIDENCE_DIFF_STAT: shorten(stat, 8_000),
    EVIDENCE_DIFF: shorten(diff, 48_000),
  };
  const selector = { ...phase, kind: 'agent', role: undefined, permissions: [PERMISSIONS.READ_ONLY] };
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    await rm(planPath, { force: true });
    try {
      const result = await runAgent(selector, ctx, prompt);
      if (result.repositoryChange) throw Object.assign(new Error(result.repositoryChange), { repositoryChanged: true });
      await recordManifest(ctx, { ...result.manifest, role: 'evidence-selection' });
      return await readPlan();
    } catch (error) {
      if (error.repositoryChanged || error instanceof CheckoutBranchError) throw error;
      log(`  evidence selection attempt ${attempt} failed: ${error.message.split('\n')[0]}`);
    }
  }
  return null;
}

async function runEvidence(phase, ctx, variables, { disabled, rerun }) {
  const config = ctx.config.evidence;
  const { git, state } = ctx;
  const startedAt = new Date().toISOString();
  const started = performance.now();
  const approved = latestApprovedReview(state);
  const inputSha = approved?.sha ?? null;
  const evidence = /** @type {import('./types.js').EvidenceResult} */ ({
    plan: null,
    receipts: [],
    committed: false,
    dir: config.dir,
    outcome: 'attention',
  });
  /** @param {{reason?: string, stalled?: string, skipped?: boolean}} [details] */
  const finish = async ({ reason, stalled, skipped = false } = {}) => {
    evidence.reason = reason ?? stalled;
    if (skipped) evidence.outcome = 'skipped';
    await recordManifest(
      ctx,
      manifestEntry(phase, ctx, {
        inputSha,
        outputSha: await git.revParse(),
        status: stalled ? 'stalled' : 'completed',
        evidenceEvent: 'evidence-finished',
        evidence,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: Math.round(performance.now() - started),
      }),
    );
    log(`  evidence: ${evidence.outcome}${evidence.reason ? ` (${evidence.reason})` : ''}`);
    return { stalled };
  };
  const progress = (type, details = {}) =>
    recordManifest(
      ctx,
      manifestEntry(phase, ctx, {
        inputSha,
        status: 'completed',
        evidenceEvent: type,
        startedAt,
        ...details,
      }),
    );
  const previous = state.manifest.entries.findLast(
    (entry) => entry.phase === phase.name && ['evidence-started', 'evidence-finished'].includes(entry.evidenceEvent),
  );
  let head = await git.revParse();
  const pending = await evidenceWorktreePaths(git);
  const interrupted =
    ctx.resume &&
    previous?.evidenceEvent === 'evidence-started' &&
    previous.inputSha === inputSha &&
    previous.configHash === ctx.configHash;
  const canReset =
    ctx.resume && state.data.worktreeCreated && (await git.currentBranch().catch(() => null)) === state.data.branch;
  if (
    pending.length &&
    interrupted &&
    canReset &&
    config.dir &&
    head === inputSha &&
    pending.every((path) => path.startsWith(`${config.dir}/`))
  ) {
    await cleanupEvidenceDirectory(git, config.dir, inputSha);
    log(`  restored interrupted evidence output under ${config.dir}`);
  }
  const remaining = await evidenceWorktreePaths(git);
  if (remaining.length) {
    return finish({ stalled: `evidence requires a clean worktree: ${remaining.join(', ')}` });
  }
  if (
    ctx.resume &&
    !rerun &&
    previous?.status === 'completed' &&
    previous.evidence &&
    previous.inputSha === inputSha &&
    previous.outputSha === head
  )
    return {};
  const resumingReset = interrupted && previous.evidenceResetSha === head;
  const priorCommit = (rerun || resumingReset) && approved && recordedEvidenceCommit(state, approved, head);
  const interruptedCommit =
    interrupted &&
    config.dir &&
    head !== inputSha &&
    previous.evidenceAttempt &&
    (await git.output(['log', '-1', '--format=%B', head]))
      .split('\n')
      .includes(`Aloop-Evidence-Attempt: ${previous.evidenceAttempt}`);
  const commitDir = priorCommit ? priorCommit.evidence.dir : interruptedCommit ? config.dir : null;
  const reset = canReset && Boolean(commitDir);
  if (reset) {
    const violations = await inspectEvidenceCommit(git, commitDir, inputSha, head);
    if (violations.length)
      return finish({ stalled: `evidence commit touched files outside ${commitDir}: ${violations.join(', ')}` });
  }
  const previouslyPublished =
    reset &&
    state.manifest.entries.some(
      (entry) => entry.role === 'publish' && entry.status === 'completed' && entry.remoteSha === head,
    );
  const attempt = randomUUID();
  evidence.replacesSha = reset
    ? previouslyPublished
      ? head
      : (priorCommit?.evidence.replacesSha ?? previous?.evidenceReplacesSha ?? head)
    : interrupted
      ? previous.evidenceReplacesSha
      : undefined;
  await progress('evidence-started', {
    evidenceAttempt: attempt,
    evidenceReplacesSha: evidence.replacesSha,
    ...(reset ? { evidenceResetSha: head } : {}),
  });
  if (reset) {
    log(`  resetting recorded evidence commit ${head} to approved SHA ${inputSha}`);
    await git.run(['reset', '--hard', inputSha]);
    head = await git.revParse();
  }
  if (disabled) return finish({ reason: 'disabled-by-flag', skipped: true });
  if (!approved || head !== inputSha) return finish({ reason: 'head-not-approved', skipped: true });
  const planPath = join(state.dir, 'evidence-plan.json');
  try {
    evidence.plan = await selectEvidence(phase, ctx, variables, planPath, interrupted && !rerun);
    if (evidence.plan) await writeFile(planPath, `${JSON.stringify(evidence.plan, null, 2)}\n`);
  } catch (error) {
    if (error.repositoryChanged || error instanceof CheckoutBranchError) return finish({ stalled: error.message });
    log(`  evidence selection failed: ${error.message.split('\n')[0]}`);
  }
  if (!evidence.plan) return finish({ reason: 'invalid-plan' });
  if (!evidence.plan.selected.length) {
    evidence.outcome = 'none-selected';
    return finish();
  }
  const result = await executeEvidence({
    git,
    config,
    plan: evidence.plan,
    worktree: ctx.worktree,
    runDir: state.dir,
    approvedSha: inputSha,
    attempt,
    warn: (message) => log(`  warning: ${message}`),
    onReceipt: (receipt) => progress('evidence-scenario-finished', { evidenceReceipt: receipt }),
    execute: async (name, env) => {
      const { command } = config.scenarios[name];
      const logs = join(state.dir, 'logs');
      await mkdir(logs, { recursive: true });
      const path = join(logs, `evidence-${name}.log`);
      await tee(path, `\n=== ${new Date().toISOString()} ===\n`);
      log(`  running evidence scenario ${name}`);
      const writer = createLogWriter(path);
      try {
        await runPhaseCommand(
          {
            ...commandInvocation(command, ctx.config.shell),
            env: { ...env, ALOOP_TASK_FILE: variables.TASK_FILE ?? '' },
            policy: { mode: 'host' },
          },
          {
            cwd: ctx.worktree,
            timeoutMs: config.timeoutMs,
            activeProcessPath: ctx.activeProcessPath,
            onOutput: writer.write,
          },
        );
      } catch (error) {
        writer.write(`\n${error.message}\n`);
        throw error;
      } finally {
        await writer.close();
      }
    },
  });
  evidence.receipts = result.receipts;
  evidence.committed = result.committed;
  if (
    !result.reason &&
    !result.stalled &&
    evidence.receipts.every((receipt) => receipt.valid && receipt.outcome === 'passed')
  )
    evidence.outcome = 'passed';
  return finish(result);
}

async function runPublish(phase, ctx, { remote, branch, base, approvedSha, expectedSha }) {
  const startedAt = new Date().toISOString();
  const started = performance.now();
  const inputSha = await ctx.git.revParse();
  const descriptionPath = join(ctx.state.dir, 'pr.md');
  const evidenceEntry = ctx.state.manifest.entries.findLast((entry) => entry.role === 'evidence' && entry.evidence);
  const evidence = evidenceEntry?.evidence;
  let result;
  let failure = null;
  try {
    result = await publish({
      git: ctx.git,
      remote,
      branch,
      base,
      prBodyPath: descriptionPath,
      draft: ctx.config.publish.draft ?? true,
      backend: ctx.config.publish.backend ?? 'github',
      approvedSha: expectedSha,
      bodyAppendix: evidenceMarkdown(latestEvidence(ctx.state.manifest.entries, approvedSha)),
      replacesEvidenceSha:
        evidenceEntry?.status === 'completed' &&
        evidenceEntry.inputSha === approvedSha &&
        evidenceEntry.outputSha === inputSha
          ? evidence.replacesSha
          : undefined,
      ...(phase.hermetic ? { env: hermeticEnvironment(phase.hermetic) } : {}),
    });
  } catch (error) {
    failure = error;
  }
  const outputSha = await ctx.git.revParse();
  const manifest = manifestEntry(phase, ctx, {
    inputSha,
    outputSha,
    approvedSha,
    artifacts: [...((await fileExists(descriptionPath)) ? ['pr.md'] : [])],
    startedAt,
    completedAt: new Date().toISOString(),
    durationMs: Math.round(performance.now() - started),
    ...(result
      ? {
          remoteSha: result.remoteSha,
          prUrl: result.pullRequest.url,
          pullRequest: result.pullRequest,
          status: 'completed',
        }
      : {
          status: 'stalled',
          failure: { reason: failure?.message ?? 'publishing failed' },
        }),
  });
  return { ok: Boolean(result), result, manifest, failure };
}

async function withRetries(phase, operation, { failed = /** @type {(value: any) => boolean} */ (() => false) } = {}) {
  const maxAttempts = phase.retry?.maxAttempts ?? 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const result = await operation();
      if (!failed(result)) return result;
      if (attempt === maxAttempts) return result;
    } catch (error) {
      if (
        error.containerCleanupFailed ||
        error.repositoryChanged ||
        error instanceof CheckoutBranchError ||
        attempt === maxAttempts
      ) {
        throw error;
      }
    }
    log(`  ${phase.name} attempt ${attempt}/${maxAttempts} failed; retrying`);
  }
  throw new Error(`Phase "${phase.name}" exhausted its retry policy.`);
}

async function runSetup(commands, ctx) {
  const logFile = ctx.state.logPath('setup');
  const normalizedCommands = normalizeCommandList(commands, { label: 'setup' });
  for (const normalized of normalizedCommands) {
    const { display } = normalized;
    log(`  $ ${display}`);
    const network = ctx.network.observe('setup', 'setup', ctx.state.data.phaseStartedAt);
    const writer = createLogWriter(logFile);
    let commandError;
    try {
      const invocation = commandInvocation(normalized, ctx.config.shell);
      await runCommand(invocation.command, invocation.args, {
        cwd: ctx.worktree,
        timeoutMs: ctx.config.timeoutMs,
        activeProcessPath: ctx.activeProcessPath,
        onOutput: (text, stream) => {
          writeOutput(text);
          network.write(text, stream);
          writer.write(text);
        },
      });
    } catch (error) {
      commandError = error;
    } finally {
      try {
        await network.end();
      } finally {
        await writer.close();
      }
    }
    if (commandError) {
      const detail = commandError.output ?? commandError.message;
      throw networkError(
        ctx,
        'setup',
        new Error(`Worktree setup failed for \`${display}\`: ${detail}`, { cause: commandError }),
      );
    }
  }
}

async function captureEngineVersions(agentSettings, customAdapters, cwd) {
  const versions = {};
  const engines = new Map(
    Object.values(agentSettings)
      .flatMap(engineChain)
      .map((agent) => [agent.name, agent]),
  );
  for (const [name, agent] of engines) {
    const adapter = adapterFor(name, customAdapters);
    if (!adapter.version) continue;
    try {
      const version = await adapter.version({ agent, cwd });
      if (typeof version === 'string' && version.trim()) versions[name] = version.trim();
    } catch {
      // Version capture is diagnostic context and must not make a run fail.
    }
  }
  return versions;
}

async function captureRunSnapshot({ state, rootGit, baseBranch, branch, config, agentSettings, cwd, worktree }) {
  const capturedAt = new Date().toISOString();
  const gateDefinitions = {
    default: [...config.gate],
    phases: config.resolvedPhases
      .flatMap((phase) => [phase, ...(phase.repair ?? [])])
      .filter((phase) => phase.kind === 'gate')
      .map((phase) => ({ name: phase.name, commands: [...(phase.commands ?? config.gate)] })),
  };
  const configHash = hashConfig(config);
  return {
    snapshotVersion: 1,
    capturedAt,
    runId: state.data.runId,
    baseSha: await rootGit.revParse(baseBranch),
    branch,
    baseBranch,
    resolvedConfig: canonicalizeConfig(config),
    configHash,
    // Prompt context is only fully known when each invocation runs. Keep the
    // immutable snapshot honest by pointing at the manifest's actual hashes.
    promptHashes: {
      source: 'manifest.json',
      selector: 'phases[*].promptHash',
    },
    engineVersions: await captureEngineVersions(agentSettings, config.adapters, worktree),
    aloopVersion: packageJson.version,
    gateDefinitions,
    hermetic: hermeticSnapshot(config),
    environment: {
      nodeVersion: process.version,
      platform: process.platform,
      cwd: process.cwd(),
      timestamp: capturedAt,
    },
    worktree,
    runDirectory: state.dir,
    cwd,
  };
}

class CheckoutBranchError extends Error {
  constructor(phase, current, expected) {
    super(
      `checkout is on "${current ?? 'detached HEAD'}", not the run branch "${expected}"; switch back with git switch ${expected} and resume.`,
    );
    this.phase = phase;
  }
}

async function checkoutBranchError(phase, ctx, branch) {
  const current = await ctx.git.currentBranchOrNull();
  return current === branch ? null : new CheckoutBranchError(phase, current, branch);
}

/**
 * Run an agent phase on its engine, falling back down the configured list.
 *
 * A phase engine may list fallbacks. When an attempt fails and its engine
 * reported a usage limit or an unavailable model/provider, that engine/model is
 * marked exhausted for the rest of this process and the phase runs again on
 * the next one, on the worktree as the failed attempt left it. Any other
 * failure stops the phase as before. Later phases skip exhausted engines, so a
 * spent quota is paid for once. A resume starts with a clean slate, because a
 * quota may have reset in the meantime.
 */
async function runAgent(phase, ctx, variables) {
  const configured = ctx.agentSettings[phase.name] ?? resolvePhaseAgent(ctx.config, phase);
  const chain = engineChain(configured);
  if (chain.length === 1) return runAgentAttempt(phase, ctx, variables, chain[0]);
  ctx.exhaustedEngines ??= new Set();
  const available = chain.filter((agent) => !ctx.exhaustedEngines.has(engineKey(agent)));
  for (const agent of chain.filter((candidate) => !available.includes(candidate))) {
    log(`  skipping ${describeAgent(agent)}: exhausted earlier in this run`);
  }
  // With every engine spent, run the last one anyway: it fails fast with the
  // engine's own message, which is what the operator needs to see.
  const candidates = available.length ? available : [chain.at(-1)];
  if (ctx.dryRun) {
    log(`  fallbacks: ${candidates.slice(1).map(describeAgent).join(' → ') || '(none left)'}`);
    return runAgentAttempt(phase, ctx, variables, candidates[0]);
  }
  for (const [index, agent] of candidates.entries()) {
    // A verdict the failed engine wrote before its error must not stand in for
    // the fallback's: the fallback has to write its own, or the review fails.
    // Only verdict-producing phases: a repair phase receives VERDICT_FILE as the
    // review input it must read, and a fallback needs it intact.
    if (index > 0 && phase.verdict && variables.VERDICT_FILE) await rm(variables.VERDICT_FILE, { force: true });
    try {
      return await runAgentAttempt(phase, ctx, variables, agent, { fallbackTo: candidates[index + 1] ?? null });
    } catch (error) {
      const next = candidates[index + 1];
      if (!error.usageLimit || !next || error.repositoryChanged || error.containerCleanupFailed) throw error;
      ctx.exhaustedEngines.add(engineKey(agent));
      ctx.network.clearUsageLimit();
      // The limit is handled; a run that finishes on the fallback must not
      // read as stalled on it in `status` or `watch`.
      await ctx.state.record({ usageLimit: null });
      const why = error.usageLimit.kind === 'unavailable' ? 'is unavailable' : 'hit its usage limit';
      log(`  ⚠ ${describeAgent(agent)} ${why}; falling back to ${describeAgent(next)}`);
      await tee(
        ctx.state.logPath(phase.name),
        `\n⚠ ${describeAgent(agent)} ${why} (${error.usageLimit.detail}); falling back to ${describeAgent(next)}\n`,
      );
    }
  }
  throw new Error(`${phase.name}: no engine left to run`);
}

async function runAgentAttempt(phase, ctx, variables, agent, { fallbackTo = null } = {}) {
  if (!ctx.dryRun) {
    const branchError = await checkoutBranchError(phase, ctx, variables.BRANCH);
    if (branchError) throw branchError;
  }
  const startedAt = new Date().toISOString();
  const started = performance.now();
  const inputSha = ctx.dryRun ? null : await ctx.git.revParse();
  const engineOverride = ctx.engineOverrides[phase.name];
  const adapter = adapterFor(agent.name, ctx.config.adapters);
  const worktreeWrite = permissionLevel(phase.permissions) === PERMISSIONS.WRITE_WORKTREE;
  const artifactOnly = !worktreeWrite;
  const sourceSnapshot = artifactOnly && !ctx.dryRun ? await createSourceSnapshot(ctx) : null;
  const agentRepo = sourceSnapshot?.path ?? ctx.worktree;

  try {
    const promptVariables = {
      ...variables,
      ...(sourceSnapshot ? { REPO: agentRepo } : {}),
    };
    const rendered = await renderPrompt(phase.prompt, promptVariables, {
      promptDirs: ctx.promptDirs,
    });
    const receivesOperatorNote =
      ctx.note && (ctx.note.targetPhase === phase.name || ctx.note.repairPhase === phase.name);
    const operatorNote = receivesOperatorNote ? ctx.note.text : null;
    const taskPrompt = withOperatorNote(rendered.prompt, operatorNote);
    let prompt = taskPrompt;
    let agentStatus;
    let agentSource;
    const runtimeWarnings = [];
    const commandAgent = { ...agent };
    if (agent.agent) {
      const support = adapter.agentSupport;
      if (support === 'inline') {
        const found = await resolveAgentDefinition(agent.agent, {
          engine: agent.name,
          support,
          worktree: ctx.worktree,
        });
        if (found) {
          prompt = inlineAgentPrompt(taskPrompt, agent.agent, found.body);
          agentSource = { path: found.path, hash: found.hash };
          agentStatus = 'inline';
          const previous = ctx.state.manifest.entries.findLast(
            (entry) => entry.engine?.agent === agent.agent && entry.agentSource,
          );
          if (previous && previous.agentSource.hash !== found.hash) {
            log(`  agent "${agent.agent}" definition changed since round ${previous.round ?? 1}`);
          }
        } else {
          agentStatus = 'unresolved';
          runtimeWarnings.push(agentDiagnostic('agent-not-found', phase.name, agent.name, agent.agent));
        }
      } else if (support === 'delegate') {
        prompt = adapter.delegatePrompt?.(taskPrompt, agent.agent) ?? taskPrompt;
        agentStatus = 'unconfirmed';
      } else if (support === 'native') {
        // opencode agents can live in opencode.json, which discovery does not
        // read, so a miss there is advisory: pass --agent and let opencode decide.
        const missing =
          !Object.hasOwn(ctx.config.adapters ?? {}, agent.name) &&
          ctx.agentDiagnostics.some(
            (item) =>
              item.phase === phase.name &&
              item.code === 'agent-not-found' &&
              item.engine === agent.name &&
              item.agent === agent.agent,
          );
        const advisory = missing && agent.name === 'opencode';
        agentStatus = missing ? (advisory ? 'unconfirmed' : 'unresolved') : 'native';
        if (missing && !advisory) delete commandAgent.agent;
      } else {
        agentStatus = 'unsupported';
        runtimeWarnings.push(agentDiagnostic('agent-unsupported-engine', phase.name, agent.name, agent.agent));
      }
      if (support !== 'native') delete commandAgent.agent;
    }
    const agentPrefix = prompt.endsWith(taskPrompt) ? prompt.slice(0, prompt.length - taskPrompt.length) : undefined;
    const { path } = rendered;
    const promptHash = hashText(prompt);
    log(
      `  engine: ${agent.name}${agent.model ? `   model: ${agent.model}` : ''}${agent.effort ? `   effort: ${agent.effort}` : ''}${agent.agent ? `   agent: ${agent.agent}` : ''}   prompt: ${path}`,
    );
    if (engineOverride)
      log(`  resumed override: ${describeAgent(engineOverride.from)} → ${describeAgent(engineOverride.to)}`);

    // Read-only agents inspect the disposable source snapshot. Their writable
    // added directories still point only at the run artifacts (and task file for
    // review), so changing cwd cannot reach the real worktree.
    const agentCwd = sourceSnapshot?.path ?? (artifactOnly ? ctx.state.dir : ctx.worktree);
    // Only the verdict phase's prompt is instructed to edit the task file (its
    // Code Review section), so only it is granted the external task-file repo as
    // writable. Every other artifact-only phase — pr-description included — gets
    // just its own run directory; it has no business touching the task file repo.
    const artifactOnlyDirs = phase.role === 'verdict' ? ctx.artifactDirs : [ctx.state.dir];
    const hermeticArtifactDirs = artifactOnlyDirs.filter((path) => {
      const fromWorktree = relative(ctx.worktree, path);
      return path === ctx.state.dir || isAbsolute(fromWorktree) || fromWorktree.split(/[\\/]/)[0] === '..';
    });
    const { command, args, input } = adapter.command({
      prompt,
      cwd: agentCwd,
      addDirs: worktreeWrite
        ? agentAddDirs(ctx)
        : [...artifactOnlyDirs, ...(sourceSnapshot ? [sourceSnapshot.path] : [])],
      timeoutMs: ctx.config.timeoutMs,
      agent: commandAgent,
      permissions: phase.permissions,
      artifactOnly,
    });
    const execution = phaseInvocation(phase, ctx, {
      command,
      args,
      cwd: agentCwd,
      mounts: [
        { path: ctx.worktree, mode: worktreeWrite ? 'rw' : 'ro' },
        ...(worktreeWrite
          ? ctx.addDirs.filter((path) => path !== ctx.worktree).map((path) => ({ path, mode: 'rw' }))
          : hermeticArtifactDirs.map((path) => ({ path, mode: 'rw' }))),
        ...(sourceSnapshot ? [{ path: sourceSnapshot.path, mode: 'ro' }] : []),
        ...(worktreeWrite ? [] : gitMetadataMount(ctx, 'ro')),
      ],
    });
    if (ctx.dryRun) {
      log(
        `  would run: ${[execution.command, ...execution.args].map((value) => JSON.stringify(String(value))).join(' ')}`,
      );
      log(`\n${prompt}\n`);
      return { agent, command, args, execution, dryRun: true };
    }
    const logFile = ctx.state.logPath(phase.name);
    const overrideNote = engineOverride
      ? ` (resumed override: ${describeAgent(engineOverride.from)} → ${describeAgent(engineOverride.to)})`
      : '';
    await tee(logFile, `\n=== ${new Date().toISOString()} ${describeAgent(agent)} ${phase.name}${overrideNote} ===\n`);
    // Only stdout carries the engine's structured stream; stderr is already
    // human text and passes through, so a vendor warning is never swallowed.
    const warn = async (diagnostic) => {
      const details = diagnostic.hint ? `\n  → ${diagnostic.hint} (${diagnostic.docs})` : '';
      const text = `⚠ agent ${phase.name}: ${diagnostic.message}${details}`;
      if (!ctx.agentDiagnostics.some((item) => item.phase === phase.name && item.code === diagnostic.code)) log(text);
      await tee(logFile, `${text}\n`);
    };
    for (const diagnostic of ctx.agentDiagnostics.filter(
      (item) => item.phase === phase.name && item.level === 'warn',
    )) {
      await tee(logFile, `⚠ agent ${phase.name}: ${diagnostic.message}\n  → ${diagnostic.hint} (${diagnostic.docs})\n`);
    }
    for (const diagnostic of runtimeWarnings) {
      if (!ctx.agentDiagnostics.some((item) => item.phase === phase.name && item.code === diagnostic.code))
        await warn(diagnostic);
    }
    const renderer = adapter.createRenderer?.() ?? passthroughRenderer();
    let bytesEmitted = 0;
    const writer = createLogWriter(logFile);
    const emit = (text) => {
      if (!text) return;
      bytesEmitted += Buffer.byteLength(text);
      writeOutput(text);
      writer.write(text);
    };
    const refsBefore = artifactOnly ? await ctx.git.refs() : null;
    const statusBefore = artifactOnly ? await ctx.git.status() : null;
    let commandError;
    let stderrSeen = '';
    const network = ctx.network.observe(phase.name, agent.name, ctx.state.data.phaseStartedAt, agent.name);
    try {
      await runPhaseCommand(execution, {
        cwd: execution.policy.mode === 'host' ? agentCwd : undefined,
        timeoutMs: ctx.config.timeoutMs,
        activeProcessPath: ctx.activeProcessPath,
        // Built-in adapters carry prompts on stdin to dodge Windows command shims;
        // a hermetic wrapper forwards stdin to the sandboxed process unchanged.
        input,
        onOutput: (text, stream) => {
          // Only the tail is kept, to explain a failed exit.
          if (stream === 'stderr') stderrSeen = (stderrSeen + text).slice(-16384);
          emit(stream === 'stderr' ? text : renderer.write(text));
          network.write(text, stream);
        },
      });
    } catch (error) {
      commandError = error;
    } finally {
      // A killed or failed run still has a partial line worth reading.
      try {
        emit(renderer.end());
        await network.end();
      } finally {
        await writer.close();
      }
    }
    if (agent.agent && adapter.agentSupport === 'delegate') {
      agentStatus = renderer.agentInvoked?.(agent.agent) === true ? 'confirmed' : 'unconfirmed';
      if (agentStatus === 'unconfirmed')
        await warn(agentDiagnostic('agent-unconfirmed', phase.name, agent.name, agent.agent));
    }
    const usage = renderer.usage?.() ?? adapter.usage?.() ?? null;
    // Claude exits 1 when auto mode could not check an action it then skipped,
    // even though the turn completed. Treat that exit as a warning and let the
    // phase's postconditions (artifacts, gate, review) decide the outcome.
    let uncheckedWarning = null;
    if (commandError?.code === 1 && !commandError.timedOut && autoModeUncheckedOnly(renderer.failure?.())) {
      const denials = /** @type {{count?: number, tools?: string[]} | undefined} */ (
        renderer.failure().permissionDenials
      );
      uncheckedWarning = {
        code: 'auto-mode-unchecked',
        message:
          `${agent.name} exited 1 because auto mode could not check ${denials?.count ?? 'some'} action(s)` +
          `${denials?.tools?.length ? ` (${denials.tools.join(', ')})` : ''}; continuing on the phase's own checks`,
      };
      commandError = undefined;
    }
    const engineFailure = commandError ? buildEngineFailure(renderer.failure?.(), stderrSeen) : null;

    // Codex's Windows sandbox may prevent an otherwise successful writer from
    // creating the linked worktree's index.lock. For adapters that declare
    // `runnerCommits`, the runner completes that narrow fallback only after the
    // agent exits successfully; failed agents must leave their work untouched
    // for diagnosis, and every other engine still stalls on a dirty tree.
    let runnerCommit = null;
    let branchError = null;
    if (
      adapter.runnerCommits === true &&
      !commandError &&
      worktreeWrite &&
      isCommitProducingPhase(phase) &&
      (await ctx.git.isDirty())
    ) {
      branchError = await checkoutBranchError(phase, ctx, variables.BRANCH);
      if (!branchError) {
        const message = commitMessageForRunner(phase);
        await ctx.git.run(['add', '--all']);
        await ctx.git.run(['commit', '-m', message]);
        runnerCommit = { message, sha: await ctx.git.revParse() };
      }
    }

    const refsAfter = artifactOnly ? await ctx.git.refs() : null;
    const refChanges =
      refsBefore && refsAfter ? classifyRefChanges(refsBefore, refsAfter, { branch: variables.BRANCH }) : null;
    const repositoryRefChange = refChanges?.blocking.length
      ? `${phase.name} phase changed repository refs: ${refChanges.blocking.join(', ')}`
      : null;
    const ownRef = `refs/heads/${variables.BRANCH}`;
    const ownRefDeleted = refsBefore?.has(ownRef) && !refsAfter?.has(ownRef);
    const outputSha = await ctx.git.revParse().catch((error) => {
      // Deleting the checked-out branch can leave HEAD without a commit.
      if (!ownRefDeleted) throw error;
      return null;
    });
    const worktreeChange =
      artifactOnly &&
      // A deleted run branch is reported by the ref check, so don't also report "advanced HEAD ... to null".
      (outputSha !== inputSha && outputSha !== null
        ? `${phase.name} phase advanced HEAD from ${inputSha} to ${outputSha}`
        : statusBefore !== (await ctx.git.status())
          ? `${phase.name} phase changed files in the worktree`
          : null);
    const repositoryChange =
      [branchError?.message, worktreeChange, repositoryRefChange].filter(Boolean).join('\n') || null;
    const warnings = [];
    if (uncheckedWarning) {
      await warn(uncheckedWarning);
      warnings.push({ code: uncheckedWarning.code });
    }
    if (!repositoryChange && !commandError && refChanges?.ignored.length) {
      const refs = refChanges.ignored;
      const names = refs.slice(0, 10).join(', ');
      const more = refs.length > 10 ? ` (+${refs.length - 10} more)` : '';
      const code = 'foreign-ref-change';
      await warn({ code, message: `refs changed outside this run during the phase (ignored): ${names}${more}` });
      warnings.push({ code, refs });
    }
    // A usage limit or outage on an engine with a fallback left is not a stall:
    // runAgent retries the phase on the next engine.
    const usageLimit = commandError ? network.usageLimit() : null;
    // A container that could not be cleaned up is a hard stop whatever else failed.
    const fallingBack = Boolean(usageLimit && fallbackTo && !commandError?.containerCleanupFailed);
    if (commandError && !fallingBack) commandError = networkError(ctx, phase.name, commandError);
    const manifest = manifestEntry(phase, ctx, {
      inputSha,
      outputSha,
      promptHash,
      promptInput: {
        template: phase.prompt,
        templateBody: rendered.body,
        variables: promptVariables,
        operatorNote,
        ...(agentPrefix ? { agentPrefix } : {}),
        ...(agentPrefix === undefined ? { wrappedPrompt: prompt } : {}),
      },
      artifacts: [`${phase.name}.log`],
      ...(warnings.length ? { warnings } : {}),
      engine: engineRecord(agent),
      engineInvoked: true,
      ...(agentStatus ? { agentStatus } : {}),
      ...(agentSource ? { agentSource } : {}),
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: Math.round(performance.now() - started),
      ...(usage?.tokens !== undefined ? { tokens: usage.tokens } : {}),
      ...(usage?.cost !== undefined ? { cost: usage.cost } : {}),
      ...(runnerCommit ? { runnerCommit } : {}),
      ...(commandError
        ? {
            status: fallingBack ? 'failed' : 'stalled',
            failure: {
              command,
              code: commandError.code ?? null,
              timedOut: Boolean(commandError.timedOut),
              ...(commandError.networkStall ? { reason: commandError.message } : {}),
              ...(engineFailure ? { engine: engineFailure } : {}),
              ...(usageLimit ? { usageLimit: { kind: usageLimit.kind, detail: usageLimit.detail } } : {}),
            },
            ...(fallingBack ? { fallback: engineRecord(fallbackTo) } : {}),
          }
        : {}),
      execution: execution.policy,
      ...(!commandError && phase.name === 'pr-description' && (await fileExists(join(ctx.state.dir, 'pr.md')))
        ? { artifacts: [`${phase.name}.log`, 'pr.md'] }
        : {}),
    });
    if (repositoryChange && commandError && !commandError.containerCleanupFailed) {
      const error = new Error(repositoryChange, { cause: commandError });
      await recordManifest(ctx, { ...manifest, status: 'stalled', failure: { reason: repositoryChange } });
      throw Object.assign(error, { repositoryChanged: true });
    }
    if (commandError) {
      await recordManifest(ctx, manifest);
      throw usageLimit ? Object.assign(commandError, { usageLimit }) : commandError;
    }

    return {
      agent,
      bytesEmitted,
      repositoryChange,
      repositoryRefChange,
      execution: execution.policy,
      manifest,
    };
  } finally {
    await sourceSnapshot?.cleanup();
  }
}

export async function runLoop(options = {}) {
  const { args, confirmInput = null, terminalOpener = openTerminalInput } = options;
  const cwd = args.cwd ?? process.cwd();
  const rootGit = new GitFacade(cwd);
  const repoRoot = await rootGit.toplevel();
  const operatorNote = await resolveOperatorNote(args, cwd);

  if (args.config && args.overrideEngine) {
    throw new Error(
      '--config and --override-engine cannot be used together; configure engines in the supplied config file.',
    );
  }
  /** @type {Config} */
  const config = await loadConfig(
    repoRoot,
    {
      ...(args.maxRounds ? { maxRounds: args.maxRounds } : {}),
      ...(args.noJudge ? { judge: null } : args.onRepeat ? { judge: { onRepeat: args.onRepeat } } : {}),
      ...(args.phases ? { phases: args.phases } : {}),
      ...(args.noWorktree ? { worktrees: false } : {}),
    },
    args.config ? resolve(cwd, args.config) : undefined,
  );
  if (args.engine && !args.overrideEngine) {
    // A model/effort string is vendor-specific — `gpt-5.6-terra` means nothing
    // to gemini — so switching to a different engine must not inherit the
    // previous engine's model/effort. Carry them over only when the engine is
    // unchanged; --model/--effort below can still set them explicitly.
    const previousDefault = config.engines.default;
    // An explicit engine choice means "run this one": drop the fallback chain.
    const { fallbacks: _fallbacks, ...previousPrimary } = previousDefault;
    const base = args.engine === previousDefault.name ? previousPrimary : { name: args.engine };
    config.engines.default = validateAgent({ ...base, name: args.engine }, config.adapters);
    dropStalePhaseEngineSettings(config, previousDefault);
  }
  if ((args.model || args.effort) && !args.overrideEngine) {
    const { fallbacks: _fallbacks, ...primary } = config.engines.default;
    config.engines.default = validateAgent(
      {
        ...primary,
        ...(args.model ? { model: args.model } : {}),
        ...(args.effort ? { effort: args.effort } : {}),
      },
      config.adapters,
    );
  }
  if (args.overrideEngine && !args.resume) {
    throw new Error('--override-engine requires --resume.');
  }
  if (args.overrideEngine && !args.engine) {
    throw new Error('--override-engine requires --engine <name>.');
  }

  let task = args.task ?? null;
  let rawTaskFile = args.taskFile ?? null;
  let taskFile = rawTaskFile
    ? rawTaskFile === '-'
      ? '-'
      : isAbsolute(rawTaskFile)
        ? rawTaskFile
        : resolve(cwd, rawTaskFile)
    : null;

  const name = args.name ? slugFor(args.name) : taskFile && taskFile !== '-' ? slugFor(taskFile) : null;

  if (!name) {
    throw new Error('A run needs an identity: pass --name <slug>, or --task-file <path> to derive one.');
  }
  const slug = name;
  const configuredBranch = args.branch ?? `${config.branchPrefix}${slug}`;
  const runsDir = resolve(repoRoot, config.runsDir);
  if (!args.dryRun && !args.resume && !config.worktrees) await assertCleanCheckout(rootGit, repoRoot);
  const state = await RunState.open(
    runsDir,
    slug,
    { task, taskFile: taskFile === '-' ? null : taskFile, name, branch: configuredBranch, repoRoot },
    {
      readOnly: Boolean(args.dryRun),
      resume: Boolean(args.resume),
      lock: !args.dryRun,
      runtimes: hermeticRuntimes(config),
    },
  );
  const network = createNetworkMonitor({
    name,
    log,
    persist: (snapshot) => state.record({ network: snapshot }),
    persistUsageLimit: (snapshot) => state.record({ usageLimit: snapshot }),
    resumePhase: (name) =>
      config.resolvedPhases.find(
        (phase) =>
          phase.name === name ||
          [...(phase.reviewers ?? []), ...(phase.repair ?? [])].some((child) => child.name === name),
      )?.name ?? name,
  });

  let runStarted = false;
  // Whichever alternate renderer (quiet or TUI) is live; stopped exactly once.
  let activeRenderer = null;
  try {
    const persistedName = args.resume ? state.data.name : null;
    if (persistedName && args.name && slugFor(args.name) !== persistedName) {
      throw new Error(`Saved run used identity "${persistedName}"; cannot resume with --name "${args.name}".`);
    }
    const persistedTaskFile = args.resume ? state.data.taskFile : null;
    const taskPathInRunDir = rawTaskFile === '-' ? join(state.dir, 'task.md') : null;
    const intendedTaskFile = taskPathInRunDir ?? taskFile;
    if (persistedTaskFile && intendedTaskFile && intendedTaskFile !== persistedTaskFile) {
      throw new Error(
        `Saved run used task file "${persistedTaskFile}"; cannot resume with --task-file "${intendedTaskFile}".`,
      );
    }
    const persistedTask = args.resume ? (state.data.task ?? null) : null;
    if (args.resume && args.task != null && args.task !== persistedTask) {
      throw new Error(`Saved run used task "${persistedTask ?? ''}"; cannot resume with --task "${args.task}".`);
    }

    if (args.resume) {
      if (!taskFile && persistedTaskFile) taskFile = persistedTaskFile;
      if (task == null && persistedTask != null) task = persistedTask;
    }

    const requestedPreset = args.preset ?? config.preset ?? null;
    const configuredPreset = typeof requestedPreset === 'string' && requestedPreset.trim() ? requestedPreset : null;
    const hasSavedPreset = args.resume && Object.hasOwn(state.data, 'preset');
    const savedPreset =
      hasSavedPreset && typeof state.data.preset === 'string' && state.data.preset.trim()
        ? state.data.preset
        : hasSavedPreset
          ? null
          : undefined;
    if (hasSavedPreset && args.preset !== undefined && configuredPreset !== savedPreset) {
      throw new Error(
        `Saved run used preset "${savedPreset ?? ''}"; cannot resume with --preset "${args.preset}". Start a new run instead.`,
      );
    }
    const preset = hasSavedPreset ? savedPreset : configuredPreset;
    const presetResolutionCwd = args.resume && typeof state.data.presetCwd === 'string' ? state.data.presetCwd : cwd;
    const presetPromptDir = await resolvePresetPromptDir(preset, { cwd: presetResolutionCwd });

    const persistedBranch = args.resume ? state.data.branch : null;
    if (persistedBranch && args.branch && args.branch !== persistedBranch) {
      throw new Error(
        `Saved run used branch "${persistedBranch}"; cannot resume with --branch "${args.branch}". Start a new run instead of resuming with a different branch.`,
      );
    }
    const branch = persistedBranch ?? configuredBranch;
    const persistedBaseBranch = args.resume ? state.data.baseBranch : null;
    if (persistedBaseBranch && args.baseBranch && args.baseBranch !== persistedBaseBranch) {
      throw new Error(
        `Saved run used base branch "${persistedBaseBranch}"; cannot resume with --base-branch "${args.baseBranch}". Start a new run instead of resuming with a different base.`,
      );
    }
    const baseBranch = persistedBaseBranch ?? args.baseBranch ?? config.baseBranch;
    if (args.baseBranch && !(await rootGit.localBranchExists(baseBranch))) {
      throw new Error(`--base-branch "${baseBranch}" does not exist locally. Fetch or check it out first.`);
    }

    if (!args.yes && !args.dryRun) {
      await ensureConfirmationAvailable(confirmInput, terminalOpener);
    }

    if (rawTaskFile === '-') {
      const canReuseMaterializedTask =
        args.resume && state.data.taskFile === taskPathInRunDir && (await fileExists(taskPathInRunDir));
      if (canReuseMaterializedTask) {
        taskFile = taskPathInRunDir;
      } else {
        const content = await readStdin();
        if (!content || !content.trim()) {
          throw new Error('no data on stdin for --task-file -');
        }
        taskFile = taskPathInRunDir;
        if (!args.dryRun) {
          await writeFile(taskFile, content, 'utf8');
        }
        await state.record({ taskFile });
      }
    }
    await state.record({ status: 'running', preset, presetCwd: preset ? presetResolutionCwd : null });
    runStarted = true;
    const configuredAgentSettings = Object.fromEntries(
      agentPhases(config).map((phase) => [phase.name, resolvePhaseAgent(config, phase)]),
    );
    const savedAgentSettings = args.resume && !args.config ? state.data.agentSettings : null;
    if (savedAgentSettings) {
      for (const phaseName of Object.keys(configuredAgentSettings)) {
        if (!savedAgentSettings[phaseName]) {
          throw new Error(
            `Saved run settings do not include agent phase "${phaseName}"; start a new run instead of resuming with a different phase list.`,
          );
        }
        validateAgent(savedAgentSettings[phaseName], config.adapters);
      }
    }
    let agentSettings = savedAgentSettings ?? configuredAgentSettings;
    let engineOverrides = {};
    if (args.overrideEngine) {
      if (!savedAgentSettings) {
        throw new Error('--override-engine requires saved agent settings from an earlier run.');
      }
      ({ agentSettings, overrides: engineOverrides } = overrideSavedEngines(
        savedAgentSettings,
        { engine: args.engine, model: args.model, effort: args.effort },
        config.adapters,
      ));
      if (Object.keys(engineOverrides).length > 0) {
        const engineOverride = {
          at: new Date().toISOString(),
          engine: args.engine,
          phases: engineOverrides,
        };
        await state.record({
          agentSettings,
          engineOverrides: [...(state.data.engineOverrides ?? []), engineOverride],
        });
        log('  resumed engine override:');
        for (const [phaseName, override] of Object.entries(engineOverrides)) {
          log(`    ${phaseName}: ${describeAgent(override.from)} → ${describeAgent(override.to)}`);
        }
      }
    } else if (!savedAgentSettings) {
      const configOverrides =
        args.resume && args.config
          ? [...(state.data.configOverrides ?? []), configOverrideRecord(config, resolve(cwd, args.config))]
          : state.data.configOverrides;
      await state.record({ agentSettings, ...(configOverrides ? { configOverrides } : {}) });
    }

    const savedWorktree = args.resume
      ? await resumedWorktree(rootGit, repoRoot, branch, state.data.worktree, { dryRun: args.dryRun })
      : null;
    const { worktree, created, worktreeCreated, willCreate } = savedWorktree
      ? { worktree: savedWorktree, created: false, worktreeCreated: false, willCreate: false }
      : args.dryRun
        ? { ...(await planWorktree(rootGit, config, slug, branch, repoRoot)), created: false, worktreeCreated: false }
        : {
            ...(await setupWorktree(rootGit, config, slug, branch, repoRoot, baseBranch, { resume: args.resume })),
            willCreate: false,
          };
    const worktreeGit = new GitFacade(worktree);
    const gitCommonDir = args.dryRun ? null : resolve(worktree, await worktreeGit.commonDir());
    const ownsWorktree = !savedWorktree
      ? worktreeCreated
      : state.data.worktreeCreated === true && (await samePath(savedWorktree, state.data.worktree));
    await state.record({ worktree, branch, baseBranch, worktreeCreated: ownsWorktree });
    await state.saveManifest({
      runId: state.data.runId,
      name: state.data.name,
      task: task ?? null,
      taskFile,
      branch,
      baseBranch,
      repoRoot,
      worktree,
      worktreeCreated: ownsWorktree,
      snapshot: 'snapshot.json',
    });
    if (args.baseBranch && !created) {
      log(`  note: branch "${branch}" already has a worktree or exists; --base-branch has no effect on this run.`);
    }

    // The agent's writable set: its checkout, the run directory it must write the
    // verdict into, and the task-file directory when the file is outside the
    // agent's checkout. Same-repository task files retain their source path, so
    // their containing directory must be granted explicitly in worktree mode.
    const taskFileGit = taskFile ? new GitFacade(dirname(taskFile)) : null;
    const taskFileRepo = taskFileGit ? await taskFileGit.toplevel().catch(() => null) : null;
    const taskFileAccessDir = taskFileRepo === repoRoot ? dirname(taskFile) : taskFileRepo;

    const artifactDirs = [state.dir];
    if (taskFileAccessDir && !artifactDirs.includes(taskFileAccessDir)) artifactDirs.push(taskFileAccessDir);

    const remote = config.remote ?? (await rootGit.defaultRemote()) ?? 'origin';
    if (config.remote && !(await rootGit.remoteExists(config.remote))) {
      throw new Error(`Configured remote "${config.remote}" does not exist in ${repoRoot}.`);
    }
    const ctx = {
      config,
      worktree,
      gitCommonDir,
      addDirs: [worktree, ...artifactDirs, ...gitMetadataDirs({ worktree, gitCommonDir })],
      artifactDirs,
      state,
      git: worktreeGit,
      agentSettings,
      engineOverrides,
      agentDiagnostics: [],
      budgetWarnings: new Set(),
      configHash: hashConfig(config),
      note: operatorNote,
      resume: Boolean(args.resume),
      dryRun: args.dryRun,
      remote,
      baseBranch,
      promptDirs: [join(repoRoot, config.promptDir), ...(presetPromptDir ? [presetPromptDir] : [])],
      activeProcessPath: join(state.dir, 'active-command.json'),
      network,
    };

    // Quiet goes in before setup: `npm ci` and friends are the noisiest output
    // of a fresh run. Dry runs keep plain output — their rendered prompts are
    // the point.
    const quiet = resolveQuiet(args, config);
    const progressOutput = getProgressOutput();
    if (!args.dryRun && quiet.enabled) {
      activeRenderer = createQuietRenderer({
        heartbeatMs: quiet.heartbeatMs,
        output: progressOutput,
        network: () => network.current(state.data.phaseStartedAt),
      });
      setRenderer(activeRenderer);
    }

    const resumeSetup = args.resume && state.data.stalled?.phase === 'setup' && state.data.network?.source === 'setup';
    if ((worktreeCreated || willCreate || resumeSetup) && config.setup.length) {
      log(`setup     : ${formatCommands(config.setup, 'setup')}`);
      if (!args.dryRun) {
        await state.enterPhase('setup');
        await runSetup(config.setup, ctx);
        if (resumeSetup) await state.record({ stalled: null });
      }
    }

    const variables = {
      TASK: task ?? '',
      TASK_FILE: taskFile ?? '',
      TASK_NAME: name,
      TASK_DIR: taskFile ? dirname(taskFile) : cwd,
      TASK_CONTEXT: buildTaskContext({ task, taskFile }),
      BRANCH: branch,
      BASE_BRANCH: baseBranch,
      REPO: worktree,
      RUN_DIR: state.dir,
      REMOTE: remote,
      GATE_COMMANDS:
        config.gate.map((entry, index) => normalizeCommandEntry(entry, { label: 'gate', index }).display).join('\n') ||
        '(none configured)',
      UNRESOLVED_FINDINGS: formatFindings(state.data.unresolvedFindings ?? []),
    };

    if (!args.dryRun && !(await state.hasSnapshot())) {
      await state.saveSnapshot(
        await captureRunSnapshot({
          state,
          rootGit,
          baseBranch,
          branch,
          config,
          agentSettings,
          cwd,
          worktree,
        }),
      );
    }

    log(`task      : ${name}`);
    if (taskFile) log(`task file : ${taskFile}`);
    const branchDetail = args.dryRun && !config.worktrees ? ' (will switch in place)' : created ? ' (created)' : '';
    log(`branch    : ${branch}${branchDetail}`);
    log(`base      : ${baseBranch}`);
    if (presetPromptDir) log(`preset    : ${preset} (${presetPromptDir})`);
    log(`worktree  : ${worktree}`);
    log(`run dir   : ${state.dir}`);
    log(`phases    : ${config.resolvedPhases.map((phase) => phase.name).join(' → ')}`);
    logAgentSettings(agentSettings);
    ctx.agentDiagnostics = await diagnoseAgents(config, { repoRoot, baseBranch, agentSettings });
    for (const diagnostic of ctx.agentDiagnostics.filter((item) => item.level === 'warn')) {
      const text = `⚠ agent ${diagnostic.phase}: ${diagnostic.message}\n  → ${diagnostic.hint} (${diagnostic.docs})`;
      log(text);
      if (!args.dryRun) await tee(join(state.dir, 'agents.log'), `${text}\n`);
    }
    if (args.dryRun) logJudge(config.judge);
    if (!args.dryRun && quiet.enabled) {
      const heartbeat = quiet.heartbeatMs > 0 ? `heartbeat every ${quiet.heartbeatMs / 60000}m` : 'heartbeat off';
      log(`output    : quiet (${heartbeat}; full logs in ${state.dir})`);
    }

    /** @type {Summary} */
    const summary = {
      phases: [],
      stalled: null,
      branch,
      baseBranch,
      remote,
      worktree,
      runDir: state.dir,
      task: name,
      taskFile,
      prUrl: state.data.prUrl ?? state.manifestMetadata.prUrl ?? null,
      pullRequest: state.data.pullRequest ?? state.manifestMetadata.pullRequest ?? null,
    };

    if (
      !args.dryRun &&
      !quiet.enabled &&
      !progressOutput &&
      tuiEnabled({ isTTY: process.stdout.isTTY, noTui: args.noTui })
    ) {
      activeRenderer = createTuiRenderer({ config, state, summary });
      setRenderer(activeRenderer);
    }

    const operations = /** @satisfies {Operations} */ ({
      budgetStatus,
      markBudgetExhaustedComplete,
      manifestEntry,
      markStalledManifest,
      recordBudgetStall,
      recordManifest,
      runAgent,
      runEvidence,
      runGate,
      runPublish,
      withRetries,
    });

    await runPhases({
      args,
      config,
      state,
      ctx,
      variables,
      summary,
      remote,
      branch,
      baseBranch,
      confirmInput,
      terminalOpener,
      operations,
    }).catch(async (error) => {
      if (!(error instanceof CheckoutBranchError)) throw error;
      summary.stalled = { phase: error.phase.name, reason: error.message };
      await recordManifest(
        ctx,
        manifestEntry(error.phase, ctx, { status: 'stalled', failure: { reason: error.message } }),
      );
    });

    if (summary.stalled) {
      const reason = network.failure(summary.stalled.phase, state.data.phaseStartedAt);
      if (reason) summary.stalled.reason = reason;
    }
    // Keep the last entered phase and its start time for completed or stalled runs.
    await state.record({
      status: summary.stalled ? 'stalled' : 'completed',
      ...(summary.stalled ? { stalled: summary.stalled } : {}),
    });
    if (activeRenderer) {
      activeRenderer.stop();
      resetRenderer();
      activeRenderer = null;
    }
    report(summary, formatFindings);
    return summary;
  } catch (error) {
    // A crash also retains the phase that was running for later inspection.
    if (runStarted && !args.dryRun) {
      await state
        .record({
          status: 'stalled',
          ...(error.networkStall ? { stalled: error.networkStall } : {}),
        })
        .catch(() => {});
    }
    throw error;
  } finally {
    if (activeRenderer) {
      activeRenderer.stop();
      resetRenderer();
    }
    await state.release();
  }
}
