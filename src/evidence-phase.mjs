import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PERMISSIONS } from './adapters.mjs';
import { CheckoutBranchError } from './agent-invocation.mjs';
import { commandInvocation } from './command.mjs';
import {
  cleanupEvidenceDirectory,
  evidenceWorktreePaths,
  executeEvidence,
  inspectEvidenceCommit,
  normalizeEvidencePlan,
} from './evidence.mjs';
import { runPhaseCommand } from './hermetic.mjs';
import { createLogWriter } from './log-writer.mjs';
import { latestApprovedReview, recordedEvidenceCommit } from './policy.mjs';
import { log } from './reporter.mjs';

export async function selectEvidence(phase, ctx, variables, planPath, reusePlan, { recordManifest, runAgent }) {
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

export async function runEvidence(
  phase,
  ctx,
  variables,
  { disabled, rerun },
  { manifestEntry, recordManifest, runAgent, tee },
) {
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
    evidence.plan = await selectEvidence(phase, ctx, variables, planPath, interrupted && !rerun, {
      recordManifest,
      runAgent,
    });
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
