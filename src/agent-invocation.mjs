import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import {
  adapterFor,
  engineChain,
  engineKey,
  permissionLevel,
  PERMISSIONS,
  passthroughRenderer,
  resolvePhaseAgent,
} from './adapters.mjs';
import { agentDiagnostic, inlineAgentPrompt, resolveAgentDefinition } from './agents.mjs';
import { runCommand } from './command.mjs';
import { autoModeUncheckedOnly, buildEngineFailure } from './failure.mjs';
import { classifyRefChanges, GitFacade } from './git.mjs';
import { runPhaseCommand } from './hermetic.mjs';
import { createLogWriter } from './log-writer.mjs';
import { hashText } from './manifest.mjs';
import {
  fileExists,
  gitMetadataMount,
  manifestEntry,
  networkError,
  phaseInvocation,
  recordManifest,
  tee,
} from './phase-helpers.mjs';
import { renderPrompt, withOperatorNote } from './prompts.mjs';
import { describeAgent, log, writeOutput } from './reporter.mjs';

export class CheckoutBranchError extends Error {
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

// Directories the agent CLI is told it may write. Unlike gitMetadataDirs, this
// always includes the Git common dir, even when it sits inside the checkout
// (no-worktree mode): Codex's workspace-write sandbox keeps `.git` read-only
// unless it is granted explicitly. Container mounts keep using ctx.addDirs.
function agentAddDirs(ctx) {
  return [...new Set([...ctx.addDirs, ...(ctx.gitCommonDir ? [ctx.gitCommonDir] : [])])];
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
export async function runAgent(phase, ctx, variables) {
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

function createAgentWarner(phase, ctx, logFile) {
  return async (diagnostic) => {
    const details = diagnostic.hint ? `\n  → ${diagnostic.hint} (${diagnostic.docs})` : '';
    const text = `⚠ agent ${phase.name}: ${diagnostic.message}${details}`;
    if (!ctx.agentDiagnostics.some((item) => item.phase === phase.name && item.code === diagnostic.code)) log(text);
    await tee(logFile, `${text}\n`);
  };
}

async function resolveAgentPrompt(phase, ctx, promptVariables, agent, adapter, engineOverride) {
  const rendered = await renderPrompt(phase.prompt, promptVariables, {
    promptDirs: ctx.promptDirs,
  });
  const receivesOperatorNote = ctx.note && (ctx.note.targetPhase === phase.name || ctx.note.repairPhase === phase.name);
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
  const promptHash = hashText(prompt);
  log(
    `  engine: ${agent.name}${agent.model ? `   model: ${agent.model}` : ''}${agent.effort ? `   effort: ${agent.effort}` : ''}${agent.agent ? `   agent: ${agent.agent}` : ''}   prompt: ${rendered.path}`,
  );
  if (engineOverride)
    log(`  resumed override: ${describeAgent(engineOverride.from)} → ${describeAgent(engineOverride.to)}`);
  return {
    rendered,
    operatorNote,
    prompt,
    agentPrefix,
    promptHash,
    agentStatus,
    agentSource,
    runtimeWarnings,
    commandAgent,
  };
}

async function executeAgentCommand({
  phase,
  ctx,
  agent,
  adapter,
  artifactOnly,
  execution,
  agentCwd,
  input,
  engineOverride,
  runtimeWarnings,
  agentStatus,
  logFile,
  warn,
}) {
  const overrideNote = engineOverride
    ? ` (resumed override: ${describeAgent(engineOverride.from)} → ${describeAgent(engineOverride.to)})`
    : '';
  await tee(logFile, `\n=== ${new Date().toISOString()} ${describeAgent(agent)} ${phase.name}${overrideNote} ===\n`);
  for (const diagnostic of ctx.agentDiagnostics.filter((item) => item.phase === phase.name && item.level === 'warn')) {
    await tee(logFile, `⚠ agent ${phase.name}: ${diagnostic.message}\n  → ${diagnostic.hint} (${diagnostic.docs})\n`);
  }
  for (const diagnostic of runtimeWarnings) {
    if (!ctx.agentDiagnostics.some((item) => item.phase === phase.name && item.code === diagnostic.code))
      await warn(diagnostic);
  }
  // Only stdout carries the engine's structured stream; stderr is already
  // human text and passes through, so a vendor warning is never swallowed.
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
  let resolvedAgentStatus = agentStatus;
  if (agent.agent && adapter.agentSupport === 'delegate') {
    resolvedAgentStatus = renderer.agentInvoked?.(agent.agent) === true ? 'confirmed' : 'unconfirmed';
    if (resolvedAgentStatus === 'unconfirmed')
      await warn(agentDiagnostic('agent-unconfirmed', phase.name, agent.name, agent.agent));
  }
  const usage = renderer.usage?.() ?? adapter.usage?.({ stderr: stderrSeen }) ?? null;
  const quota = renderer.quota?.() ?? null;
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
  return {
    agentStatus: resolvedAgentStatus,
    bytesEmitted,
    refsBefore,
    statusBefore,
    commandError,
    engineFailure,
    usage,
    quota,
    uncheckedWarning,
    network,
  };
}

async function checkAgentOutcomeAndRecord({
  phase,
  ctx,
  variables,
  agent,
  adapter,
  worktreeWrite,
  artifactOnly,
  inputSha,
  command,
  execution,
  rendered,
  promptVariables,
  operatorNote,
  agentPrefix,
  prompt,
  promptHash,
  agentStatus,
  agentSource,
  startedAt,
  started,
  bytesEmitted,
  refsBefore,
  statusBefore,
  commandError,
  engineFailure,
  usage,
  quota,
  uncheckedWarning,
  network,
  fallbackTo,
  warn,
}) {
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
    ...(quota ? { quota } : {}),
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
            ...(usageLimit
              ? {
                  usageLimit: {
                    kind: usageLimit.kind,
                    at: usageLimit.at,
                    resetsAt: usageLimit.resetsAt,
                    detail: usageLimit.detail,
                  },
                }
              : {}),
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
    const {
      rendered,
      operatorNote,
      prompt,
      agentPrefix,
      promptHash,
      agentStatus: initialAgentStatus,
      agentSource,
      runtimeWarnings,
      commandAgent,
    } = await resolveAgentPrompt(phase, ctx, promptVariables, agent, adapter, engineOverride);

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
    const warn = createAgentWarner(phase, ctx, logFile);
    const executionResult = await executeAgentCommand({
      phase,
      ctx,
      agent,
      adapter,
      artifactOnly,
      execution,
      agentCwd,
      input,
      engineOverride,
      runtimeWarnings,
      agentStatus: initialAgentStatus,
      logFile,
      warn,
    });
    return await checkAgentOutcomeAndRecord({
      phase,
      ctx,
      variables,
      agent,
      adapter,
      worktreeWrite,
      artifactOnly,
      inputSha,
      command,
      execution,
      rendered,
      promptVariables,
      operatorNote,
      agentPrefix,
      prompt,
      promptHash,
      agentStatus: executionResult.agentStatus,
      agentSource,
      startedAt,
      started,
      bytesEmitted: executionResult.bytesEmitted,
      refsBefore: executionResult.refsBefore,
      statusBefore: executionResult.statusBefore,
      commandError: executionResult.commandError,
      engineFailure: executionResult.engineFailure,
      usage: executionResult.usage,
      quota: executionResult.quota,
      uncheckedWarning: executionResult.uncheckedWarning,
      network: executionResult.network,
      fallbackTo,
      warn,
    });
  } finally {
    await sourceSnapshot?.cleanup();
  }
}
