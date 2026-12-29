/** @typedef {import('./types.js').Config} Config */
/** @typedef {import('./types.js').Operations} Operations */
/** @typedef {import('./types.js').RunState} RunState */
/** @typedef {import('./types.js').Summary} Summary */

import { stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { formatCommands } from './config.mjs';
import { recordRunIncident, recordRunResolution } from './decision-hook.mjs';
import { evidenceMarkdown, latestEvidence } from './evidence.mjs';
import { describeJudgeEntry, judgeBlockers, readResponse } from './judge.mjs';
import {
  codePhasePostcondition,
  hasPostcondition,
  latestApprovedReview,
  phaseIsSkippable,
  publishingAttestation,
} from './policy.mjs';
import { banner, confirm, log } from './reporter.mjs';
import { assessReviewRisk } from './review-routing.mjs';
import { APPROVED, CHANGES_REQUESTED, aggregateVerdicts, formatFindings, readVerdict } from './verdict.mjs';

async function fileExists(path) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function clearVerdict(path) {
  try {
    await unlink(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function reviewResumePoint(state, phase, resume) {
  if (!resume) return { round: 1, sinceSha: null };

  const pending = state.data.pendingRepairs?.[phase.name];
  if (pending) {
    return {
      atCap: pending.round >= phase.maxRounds,
      pending,
      resumed: true,
      round: pending.round,
      sinceSha: pending.reviewedSha,
    };
  }

  const previousRound = state.data.rounds?.[phase.name] ?? 0;
  const sinceSha = state.data.reviewedShas?.[phase.name]?.[previousRound] ?? null;
  if (!sinceSha) return { round: 1, sinceSha: null };

  return {
    atCap: previousRound >= phase.maxRounds,
    resumed: true,
    round: previousRound + 1,
    sinceSha,
  };
}

async function clearPendingRepair(phase, state) {
  const pendingRepairs = { ...state.data.pendingRepairs };
  delete pendingRepairs[phase.name];
  await state.record({ pendingRepairs });
}

function previousBlocking(state, phase, round) {
  const entry = state.manifest.entries.findLast(
    (candidate) =>
      candidate.phase === phase.name &&
      candidate.round === round &&
      candidate.verdict?.blocking &&
      (!candidate.reviewGroup || candidate.aggregate),
  );
  return entry?.verdict?.blocking ?? null;
}

function formatJudgeMatches(decision, current, previous) {
  if (!decision.matches?.length) return '(none)';
  return decision.matches
    .map((match) => {
      const currentFinding = current[Number(String(match.current).replace(/^c/, ''))];
      const previousFinding = previous[Number(String(match.previous).replace(/^p/, ''))];
      return `${formatFindings([currentFinding]).replace(/^1\. /, '')} ↔ ${formatFindings([previousFinding]).replace(/^1\. /, '')}${match.probability === undefined ? '' : ` (${match.probability})`}`;
    })
    .join('\n');
}

async function judgeVerdict(phase, ctx, { round, reviewedSha, previous, current }) {
  const cached = ctx.state.data.judgements?.[phase.name]?.[round];
  if (cached?.reviewedSha === reviewedSha) return cached;
  const response = await readResponse(join(ctx.state.dir, `response-round-${round - 1}.md`));
  const decision = await judgeBlockers(ctx.config.judge, { phase: phase.name, round, previous, current, response });
  if (decision.skipped) return decision;
  const judgement = { reviewedSha, ...decision };
  await ctx.state.record({
    judgements: {
      ...ctx.state.data.judgements,
      [phase.name]: { ...(ctx.state.data.judgements?.[phase.name] ?? {}), [round]: judgement },
    },
  });
  return judgement;
}

// Judge decisions and review overrides are both persisted (so `aloop watch`
// and metrics can derive them) and logged as one structured line.
async function recordJudgeEntry(recordManifest, ctx, entry) {
  await recordManifest(ctx, entry);
  log(`  ${describeJudgeEntry(entry)}`);
}

function requiresCommitBaseline(phase) {
  return hasPostcondition(phase, 'head-advanced') || hasPostcondition(phase, 'head-advanced-or-rebuttal');
}

async function phaseHeadBefore(phase, ctx) {
  if (ctx.dryRun) return null;
  if (requiresCommitBaseline(phase)) {
    return ctx.state.baselineFor(phase.name, () => ctx.git.revParse());
  }
  if (hasPostcondition(phase, 'head-unchanged')) return ctx.git.revParse();
  return null;
}

async function invalidateGateCompletion(state, reviewedSha) {
  const gate = state.manifest.entries.findLast(
    (entry) => entry.role === 'gate' && entry.status === 'completed' && entry.outputSha === reviewedSha,
  );
  if (!gate || !state.data.completed.includes(gate.phase)) return;
  await state.record({ completed: state.data.completed.filter((name) => name !== gate.phase) });
}

function phaseAndRepairNames(phase) {
  return [phase.name, ...(phase.repair ?? []).flatMap(phaseAndRepairNames)];
}

async function invalidateFollowingPhaseState(state, phases, phaseName, variables) {
  const phaseIndex = phases.findIndex((phase) => phase.name === phaseName);
  if (phaseIndex < 0) return;
  const invalidatedNames = new Set(phases.slice(phaseIndex).flatMap(phaseAndRepairNames));

  const completed = state.data.completed.filter((name) => !invalidatedNames.has(name));
  const phaseState = Object.fromEntries(
    Object.entries(state.data.phases ?? {}).filter(([name]) => !invalidatedNames.has(name)),
  );
  const pendingRepairs = Object.fromEntries(
    Object.entries(state.data.pendingRepairs ?? {}).filter(([name]) => !invalidatedNames.has(name)),
  );
  const rounds = Object.fromEntries(
    Object.entries(state.data.rounds ?? {}).filter(([name]) => !invalidatedNames.has(name)),
  );
  const reviewedShas = Object.fromEntries(
    Object.entries(state.data.reviewedShas ?? {}).filter(([name]) => !invalidatedNames.has(name)),
  );
  const phaseBaselines = Object.fromEntries(
    Object.entries(state.data.phaseBaselines ?? {}).filter(([name]) => !invalidatedNames.has(name)),
  );
  const judgements = Object.fromEntries(
    Object.entries(state.data.judgements ?? {}).filter(([name]) => !invalidatedNames.has(name)),
  );
  const overridePhase = state.manifest.entries.findLast((entry) => entry.role === 'review-override')?.phase;
  const clearsFindings = overridePhase
    ? invalidatedNames.has(overridePhase)
    : phases.slice(phaseIndex).some((phase) => phase.verdict);
  await state.record({
    completed,
    phases: phaseState,
    pendingRepairs,
    rounds,
    reviewedShas,
    phaseBaselines,
    judgements,
    ...(clearsFindings ? { unresolvedFindings: [] } : {}),
  });
  if (clearsFindings) variables.UNRESOLVED_FINDINGS = formatFindings([]);
}

async function runRepairs(phase, ctx, baseVariables, pending, operations, { retainCheckpoint = false } = {}) {
  const { budgetStatus, manifestEntry, recordBudgetStall, recordManifest, runAgent, runGate, withRetries } = operations;
  let gateOk = pending.gateOk ?? true;
  let gateFailure = pending.gateFailure ?? null;
  for (let index = pending.nextRepair; index < phase.repair.length; index += 1) {
    const repair = phase.repair[index];
    const budget = budgetStatus(ctx);
    if (budget) {
      await recordBudgetStall(ctx, repair, budget);
      return {
        gateOk,
        gateFailure,
        stalled: budget.reason,
        stalledPhase: repair.name,
        output: budget.output,
        budgetStall: true,
      };
    }
    await ctx.state.enterPhase(repair.name);
    banner(`${repair.name} (round ${pending.round}${ctx.resume ? ' resume' : ''})`);
    if (repair.kind === 'gate') {
      if (ctx.dryRun) {
        log(`  would run: ${formatCommands(repair.commands ?? ctx.config.gate, repair.name)}`);
        gateOk = true;
      } else {
        const startedAt = new Date().toISOString();
        const inputSha = await ctx.git.revParse();
        const result = await withRetries(repair, () => runGate(repair, ctx), { failed: (attempt) => !attempt.ok });
        gateOk = result.ok;
        gateFailure = result.ok ? null : `${result.command}\n${result.output}`;
        await recordManifest(
          ctx,
          manifestEntry(repair, ctx, {
            inputSha,
            outputSha: await ctx.git.revParse(),
            round: pending.round,
            artifacts: [`${repair.name}.log`],
            gateReceipts: result.gateReceipts,
            execution: result.execution,
            startedAt,
            completedAt: new Date().toISOString(),
            durationMs: result.durationMs,
            status: result.ok ? 'completed' : 'stalled',
          }),
        );
      }
    } else {
      const headBefore = await phaseHeadBefore(repair, ctx);
      const forceNotedRepair = ctx.resume && ctx.note?.targetPhase === phase.name;
      if (!ctx.dryRun && ctx.resume && requiresCommitBaseline(repair) && !forceNotedRepair) {
        // Judge a resumed repair against the tree the reviewer saw, not the
        // stored baseline: a baseline left over from an earlier round makes
        // that round's commit look like this round's repair.
        const resumeBaseline = pending.reviewedSha ?? headBefore;
        const stalledReason = await codePhasePostcondition(repair, ctx, {
          hasFindings: pending.verdict?.blocking?.length > 0,
          headBefore: resumeBaseline,
          round: pending.round,
        });
        if (!stalledReason) {
          const outputSha = await ctx.git.revParse();
          const responsePath = join(ctx.state.dir, `response-round-${pending.round}.md`);
          await ctx.state.clearBaseline(repair.name);
          await recordManifest(
            ctx,
            manifestEntry(repair, ctx, {
              inputSha: resumeBaseline,
              outputSha,
              round: pending.round,
              artifacts: [...((await fileExists(responsePath)) ? [`response-round-${pending.round}.md`] : [])],
              status: 'completed',
            }),
          );
          await ctx.state.record({
            pendingRepairs: {
              ...ctx.state.data.pendingRepairs,
              [phase.name]: { ...pending, nextRepair: index + 1 },
            },
          });
          continue;
        }
      }
      const repairCtx =
        ctx.note?.targetPhase === phase.name ? { ...ctx, note: { ...ctx.note, repairPhase: repair.name } } : ctx;
      const result = await withRetries(repair, () =>
        runAgent(repair, repairCtx, {
          ...baseVariables,
          ROUND: pending.round,
          MAX_ROUNDS: phase.maxRounds,
          VERDICT_FILE: pending.verdictArtifact
            ? join(ctx.state.dir, pending.verdictArtifact)
            : ctx.state.verdictPath(pending.round),
          FINDINGS: formatFindings(pending.verdict?.blocking ?? []),
          SINCE_SHA: pending.reviewedSha,
          GATE_STATUS: gateOk ? 'passing' : `FAILING\n${gateFailure}`,
        }),
      );
      const stalledReason =
        result.repositoryChange ||
        (await codePhasePostcondition(repair, ctx, {
          hasFindings: pending.verdict?.blocking?.length > 0,
          headBefore,
          round: pending.round,
        }));
      if (!ctx.dryRun) {
        const responsePath = join(ctx.state.dir, `response-round-${pending.round}.md`);
        const artifacts = [
          ...result.manifest.artifacts,
          ...((await fileExists(responsePath)) ? [`response-round-${pending.round}.md`] : []),
        ];
        await recordManifest(ctx, {
          ...result.manifest,
          round: pending.round,
          artifacts,
          status: stalledReason ? 'stalled' : 'completed',
        });
      }
      if (stalledReason) return { gateOk, gateFailure, stalled: stalledReason, stalledPhase: repair.name };
      // The baseline only spans one repair attempt; the next round needs a fresh one.
      await ctx.state.clearBaseline(repair.name);
    }
    await ctx.state.record({
      pendingRepairs: {
        ...ctx.state.data.pendingRepairs,
        [phase.name]: { ...pending, nextRepair: index + 1 },
      },
    });
  }
  if (!retainCheckpoint) await clearPendingRepair(phase, ctx.state);
  return { gateOk, gateFailure };
}

async function runGateAttempt(phase, ctx, operations, options = {}) {
  const { round } = /** @type {any} */ (options);
  const { manifestEntry, recordManifest, runGate, withRetries } = operations;
  await ctx.state.enterPhase(phase.name);
  const startedAt = new Date().toISOString();
  const inputSha = await ctx.git.revParse();
  const result = await withRetries(phase, () => runGate(phase, ctx), { failed: (attempt) => !attempt.ok });
  await recordManifest(
    ctx,
    manifestEntry(phase, ctx, {
      inputSha,
      outputSha: await ctx.git.revParse(),
      artifacts: [`${phase.name}.log`],
      gateReceipts: result.gateReceipts,
      execution: result.execution,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: result.durationMs,
      status: result.ok ? 'completed' : 'stalled',
      ...(round === undefined ? {} : { round }),
    }),
  );
  return result;
}

async function runGateRepairLoop(phase, ctx, variables, operations) {
  let result = null;
  let pending = ctx.resume ? ctx.state.data.pendingRepairs?.[phase.name] : null;
  let round = pending?.round ?? 1;

  while (round <= phase.maxRounds) {
    if (pending) {
      result = {
        ok: false,
        command: phase.name,
        output: pending.gateFailure ?? '',
      };
      const repairResult = await runRepairs(phase, ctx, variables, pending, operations, { retainCheckpoint: true });
      if (repairResult.stalled) {
        return {
          result,
          stalled: repairResult.stalled,
          stalledPhase: repairResult.stalledPhase,
          budgetStall: repairResult.budgetStall,
        };
      }
      // The checkpoint's repairs have completed, so re-gate deliberately before
      // deciding whether another repair round is needed.
      result = await runGateAttempt(phase, ctx, operations, { round });
      if (result.ok) {
        await clearPendingRepair(phase, ctx.state);
        return { result };
      }
      pending = null;
      round += 1;
      continue;
    }

    result ??= await runGateAttempt(phase, ctx, operations);
    if (result.ok) return { result };

    pending = {
      round,
      reviewedSha: await ctx.git.revParse(),
      verdict: { blocking: [] },
      gateOk: false,
      gateFailure: `${result.command}\n${result.output}`,
      nextRepair: 0,
    };
    await ctx.state.record({
      pendingRepairs: { ...ctx.state.data.pendingRepairs, [phase.name]: pending },
    });
  }
  return { result };
}

async function selectReviewers(phase, ctx) {
  const additional = phase.reviewers ?? [];
  const routing = phase.name === 'review' ? ctx.config.reviewRouting : null;
  if (!routing) return { reviewers: [phase, ...additional] };
  if (ctx.dryRun) {
    log('  dry run: previewing the high-risk review path.');
    return { reviewers: [phase, ...additional] };
  }

  const baseSha = await ctx.git.revParse(ctx.baseBranch);
  const headSha = await ctx.git.revParse();
  const risk = assessReviewRisk(await ctx.git.diffNumstat(baseSha, headSha), routing);
  const count = risk.tier === 'high' ? routing.highReviewers : routing.lowReviewers;
  const reviewers = [phase, ...additional.filter((reviewer, index) => !reviewer.riskReviewer || index < count - 1)];
  return { reviewers, baseSha, headSha, reviewRouting: { ...risk, baseSha, aggregation: routing.aggregation } };
}

/**
 * Run a verdict phase and its repair phases until the verdict clears.
 *
 * Two guards keep this from spinning: a hard round cap, and a refusal to exit
 * on approval while the last gate re-check was red. Without the second one an
 * agreeable reviewer can wave through a tree that does not build.
 */
async function runVerdictLoop(phase, ctx, baseVariables, operations) {
  const { budgetStatus, recordBudgetStall, recordManifest, runAgent, withRetries } = operations;
  const resumePoint = reviewResumePoint(ctx.state, phase, ctx.resume);
  const pending = resumePoint.pending;
  const cached = pending && ctx.state.data.judgements?.[phase.name]?.[pending.round];
  if (
    pending &&
    ctx.config.judge?.onRepeat === 'continue' &&
    cached?.reviewedSha === pending.reviewedSha &&
    cached.repeated === true
  ) {
    const output = formatJudgeMatches(
      cached,
      pending.verdict.blocking,
      previousBlocking(ctx.state, phase, pending.round - 1) ?? [],
    );
    await recordJudgeEntry(recordManifest, ctx, {
      ...operations.manifestEntry(phase, ctx, { inputSha: pending.reviewedSha, outputSha: pending.reviewedSha }),
      role: 'judge',
      round: pending.round,
      status: 'completed',
      judge: cached.judge,
      decision: cached,
      action: 'continue',
      matchSummary: output,
    });
    await clearPendingRepair(phase, ctx.state);
    return {
      verdict: CHANGES_REQUESTED,
      rounds: pending.round,
      override: 'repeated-blockers',
      unresolved: pending.verdict.blocking,
      sha: pending.reviewedSha,
      output,
    };
  }
  if (resumePoint.atCap) {
    return { verdict: CHANGES_REQUESTED, rounds: phase.maxRounds, stalled: 'round cap reached' };
  }

  let round = resumePoint.round;
  let gateOk = true;
  let gateFailure = null;
  let sinceSha = resumePoint.sinceSha;

  if (resumePoint.pending) {
    const result = await runRepairs(phase, ctx, baseVariables, resumePoint.pending, operations);
    gateOk = result.gateOk;
    gateFailure = result.gateFailure;
    if (result.stalled) {
      return {
        verdict: CHANGES_REQUESTED,
        rounds: resumePoint.pending.round,
        stalled: result.stalled,
        stalledPhase: result.stalledPhase,
        budgetStall: result.budgetStall,
      };
    }
    round += 1;
  } else if (resumePoint.resumed) {
    const legacyGate = phase.repair.find((repair) => repair.kind === 'gate' && repair.recheck);
    if (legacyGate) {
      const result = await runRepairs(
        phase,
        ctx,
        baseVariables,
        {
          round: round - 1,
          reviewedSha: sinceSha,
          verdict: { blocking: [] },
          nextRepair: phase.repair.indexOf(legacyGate),
        },
        operations,
      );
      gateOk = result.gateOk;
      gateFailure = result.gateFailure;
      if (result.stalled) {
        return {
          verdict: CHANGES_REQUESTED,
          rounds: round,
          stalled: result.stalled,
          stalledPhase: result.stalledPhase,
          budgetStall: result.budgetStall,
        };
      }
    }
  }

  for (;;) {
    const budget = budgetStatus(ctx);
    if (budget) {
      const stalled = await recordBudgetStall(ctx, phase, budget);
      return {
        verdict: CHANGES_REQUESTED,
        rounds: Math.max(0, round - 1),
        stalled: stalled.reason,
        stalledPhase: stalled.phase,
        output: stalled.output,
        budgetStall: true,
      };
    }
    banner(`${phase.name} (round ${round}/${phase.maxRounds})`);
    const reviewStatusBefore = ctx.dryRun ? null : await ctx.git.status();
    const route = await selectReviewers(phase, ctx);
    const { reviewers } = route;
    if (route.reviewRouting) {
      log(`  ${route.reviewRouting.tier} risk: ${reviewers.map(({ name }) => name).join(', ')}`);
      await recordManifest(ctx, {
        ...operations.manifestEntry(phase, ctx, { inputSha: route.headSha, outputSha: route.headSha }),
        role: 'review-routing',
        round,
        reviewRouting: route.reviewRouting,
        reviewerSet: reviewers.map(({ name }) => name),
      });
    }
    const results = [];
    for (const reviewer of reviewers) {
      if (reviewer !== phase && !ctx.dryRun) {
        const reviewerBudget = budgetStatus(ctx);
        if (reviewerBudget) {
          const stalled = await recordBudgetStall(ctx, reviewer, reviewerBudget);
          return {
            verdict: CHANGES_REQUESTED,
            rounds: Math.max(0, round - 1),
            stalled: stalled.reason,
            stalledPhase: stalled.phase,
            output: stalled.output,
            budgetStall: true,
          };
        }
      }
      await ctx.state.enterPhase(reviewer.name);
      const suffix = reviewer === phase ? '' : `-${reviewer.name}`;
      const verdictPath =
        reviewer === phase ? ctx.state.verdictPath(round) : join(ctx.state.dir, `verdict${suffix}-round-${round}.json`);
      const reviewFile = `review${suffix}-round-${round}.md`;
      const attempt = await withRetries(reviewer, async () => {
        if (!ctx.dryRun) await clearVerdict(verdictPath);
        const agentResult = await runAgent(reviewer, ctx, {
          ...baseVariables,
          ...(route.baseSha ? { BASE_BRANCH: route.baseSha } : {}),
          REVIEW_TASK_FILE: reviewer.riskReviewer ? '' : baseVariables.TASK_FILE,
          ROUND: round,
          MAX_ROUNDS: phase.maxRounds,
          VERDICT_FILE: verdictPath,
          REVIEW_FILE: join(ctx.state.dir, reviewFile),
          SINCE_SHA: sinceSha ?? '(none — review the cumulative branch diff)',
          GATE_STATUS: gateOk ? 'passing' : `FAILING\n${gateFailure}`,
        });
        if (ctx.dryRun) return { verdict: { verdict: APPROVED, blocking: [] }, agentResult };
        if (agentResult.repositoryChange) return { verdict: null, agentResult };
        try {
          return { verdict: await readVerdict(verdictPath), agentResult };
        } catch (error) {
          await recordManifest(ctx, {
            ...agentResult.manifest,
            round,
            ...(reviewers.length > 1 ? { reviewGroup: phase.name } : {}),
            status: 'stalled',
            failure: { reason: error.message },
          });
          throw error;
        }
      });
      if (ctx.dryRun) continue;
      const { verdict: roleVerdict, agentResult } = attempt;
      const reviewInputSha = agentResult.manifest.inputSha;
      const reviewedSha = agentResult.manifest.outputSha;
      const reviewStatusAfter = await ctx.git.status();
      const expectedSha = route.headSha ?? results[0]?.sha ?? reviewInputSha;
      if (
        reviewInputSha !== reviewedSha ||
        expectedSha !== reviewInputSha ||
        reviewStatusBefore !== reviewStatusAfter ||
        agentResult.repositoryChange
      ) {
        const headChange =
          reviewInputSha !== reviewedSha
            ? `review phase advanced HEAD from ${reviewInputSha} to ${reviewedSha}; review changes must be gated and reviewed in a later round`
            : expectedSha !== reviewInputSha
              ? `HEAD changed from ${expectedSha} to ${reviewInputSha} before review phase ${reviewer.name}`
              : null;
        const reason = headChange
          ? [headChange, agentResult.repositoryRefChange].filter(Boolean).join('\n')
          : `${agentResult.repositoryChange || 'review phase changed files in the worktree'}; review must leave the worktree unchanged`;
        if (reviewInputSha !== reviewedSha) await invalidateGateCompletion(ctx.state, reviewInputSha);
        await recordManifest(ctx, { ...agentResult.manifest, status: 'stalled', failure: { reason } });
        return {
          verdict: CHANGES_REQUESTED,
          rounds: round,
          stalled: reason,
          output: `review input SHA: ${reviewInputSha}\nreview output SHA: ${reviewedSha}`,
        };
      }
      await recordManifest(ctx, {
        ...agentResult.manifest,
        round,
        ...(reviewers.length > 1 ? { reviewGroup: phase.name } : {}),
        artifacts: [
          ...agentResult.manifest.artifacts,
          ...((await fileExists(join(ctx.state.dir, reviewFile))) ? [reviewFile] : []),
          reviewer === phase ? `verdict-round-${round}.json` : `verdict${suffix}-round-${round}.json`,
        ],
        verdict: { ...roleVerdict, sha: reviewedSha },
      });
      results.push({ reviewer: reviewer.name, verdict: roleVerdict, sha: reviewedSha });
    }
    if (ctx.dryRun) return { verdict: APPROVED, rounds: round, dryRun: true };
    const reviewedSha = results[0].sha;
    const verdict = aggregateVerdicts(results);
    const verdictArtifact = results.length > 1 ? `verdict-aggregate-round-${round}.json` : null;
    if (verdictArtifact) {
      await writeFile(join(ctx.state.dir, verdictArtifact), `${JSON.stringify(verdict, null, 2)}\n`);
      await recordManifest(ctx, {
        ...operations.manifestEntry(phase, ctx, { inputSha: reviewedSha, outputSha: reviewedSha }),
        round,
        reviewGroup: phase.name,
        aggregate: true,
        artifacts: [verdictArtifact],
        ...(route.reviewRouting ? { reviewRouting: route.reviewRouting } : {}),
        reviewerSet: results.map(({ reviewer }) => reviewer),
        verdict: { ...verdict, sha: reviewedSha },
      });
    }
    const reviewState = {
      rounds: { ...ctx.state.data.rounds, [phase.name]: round },
      reviewedShas: {
        ...ctx.state.data.reviewedShas,
        [phase.name]: {
          ...(ctx.state.data.reviewedShas?.[phase.name] ?? {}),
          [round]: reviewedSha,
        },
      },
    };
    // Checkpoint the owed repair even when this is the final allowed round.
    // The cap stops *this* process below, but the last review's findings are
    // still unaddressed; recording them lets a resume (with a raised cap) run
    // the address phase before re-reviewing, instead of burning a fresh review
    // round on the identical tree. Resuming without raising the cap stays a
    // no-op: reviewResumePoint reports atCap while pending.round >= maxRounds.
    if (verdict.verdict === CHANGES_REQUESTED && phase.repair.length) {
      reviewState.pendingRepairs = {
        ...ctx.state.data.pendingRepairs,
        [phase.name]: { round, reviewedSha, verdict, nextRepair: 0, ...(verdictArtifact ? { verdictArtifact } : {}) },
      };
    }
    await ctx.state.record(reviewState);
    sinceSha = reviewedSha;
    log(`\n  verdict: ${verdict.verdict}${verdict.summary ? ` — ${verdict.summary}` : ''}`);

    if (verdict.verdict === CHANGES_REQUESTED && round >= 2 && ctx.config.judge && phase.repair.length) {
      const judgeEntry = (details) => ({
        ...operations.manifestEntry(phase, ctx, { inputSha: reviewedSha, outputSha: reviewedSha }),
        role: 'judge',
        round,
        ...details,
      });
      const previous = previousBlocking(ctx.state, phase, round - 1);
      if (!previous?.length) {
        await recordJudgeEntry(
          recordManifest,
          ctx,
          judgeEntry({ status: 'completed', decision: { skipped: 'no previous blocking findings' } }),
        );
      } else {
        try {
          const decision = await judgeVerdict(phase, ctx, { round, reviewedSha, previous, current: verdict.blocking });
          if (decision.skipped) {
            await recordJudgeEntry(
              recordManifest,
              ctx,
              judgeEntry({ status: 'completed', decision: { skipped: decision.skipped } }),
            );
          } else {
            await recordJudgeEntry(
              recordManifest,
              ctx,
              judgeEntry({
                status: 'completed',
                judge: decision.judge,
                decision,
                action: decision.repeated ? ctx.config.judge.onRepeat : 'keep going',
                matchSummary: formatJudgeMatches(decision, verdict.blocking, previous),
              }),
            );
            if (decision.repeated) {
              const output = formatJudgeMatches(decision, verdict.blocking, previous);
              if (ctx.config.judge.onRepeat === 'continue') {
                await clearPendingRepair(phase, ctx.state);
                return {
                  verdict: CHANGES_REQUESTED,
                  rounds: round,
                  override: 'repeated-blockers',
                  unresolved: verdict.blocking,
                  sha: reviewedSha,
                  output,
                };
              }
              return {
                verdict: CHANGES_REQUESTED,
                rounds: round,
                stalled: 'repeated blockers',
                findings: verdict.blocking,
                output,
              };
            }
          }
        } catch (error) {
          const reason = error.message ?? String(error);
          await recordJudgeEntry(recordManifest, ctx, judgeEntry({ status: 'stalled', failure: { reason } }));
          return {
            verdict: CHANGES_REQUESTED,
            rounds: round,
            stalled: `judge failed: ${reason}. Start the judge (see docs/loop.md#repeated-blocker-judge) or resume with --no-judge.`,
            findings: verdict.blocking,
          };
        }
      }
    }

    if (verdict.verdict === APPROVED && gateOk) return { verdict: APPROVED, rounds: round };
    if (verdict.verdict === APPROVED && !gateOk) {
      log('  approval withheld: the gate is still failing.');
      return {
        verdict: CHANGES_REQUESTED,
        rounds: round,
        stalled: 'approval withheld: repair gate remains failing',
        output: gateFailure,
      };
    }
    if (!phase.repair.length) {
      return { verdict: verdict.verdict, rounds: round, stalled: 'no repair phase configured' };
    }
    if (round >= phase.maxRounds) {
      return { verdict: verdict.verdict, rounds: round, stalled: 'round cap reached', findings: verdict.blocking };
    }

    const result = await runRepairs(phase, ctx, baseVariables, ctx.state.data.pendingRepairs[phase.name], operations);
    gateOk = result.gateOk;
    gateFailure = result.gateFailure;
    if (result.stalled) {
      return {
        verdict: CHANGES_REQUESTED,
        rounds: round,
        stalled: result.stalled,
        stalledPhase: result.stalledPhase,
        budgetStall: result.budgetStall,
      };
    }
    round += 1;
  }
}

/**
 * Drive phase descriptors using operations supplied by the composition root.
 *
 * @param {{
 *   args: Record<string, any>, config: Config, state: RunState, ctx: any,
 *   variables: Record<string, unknown>, summary: Summary, remote: string,
 *   branch: string, baseBranch: string, confirmInput: any,
 *   terminalOpener: any, operations: Operations,
 * }} input
 */
export async function runPhases({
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
}) {
  const {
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
  } = operations;
  let startIndex = 0;
  if (args.from) {
    startIndex = config.resolvedPhases.findIndex((phase) => phase.name === args.from);
    if (startIndex < 0) throw new Error(`--from names a phase that is not in the pipeline: ${args.from}`);
  }

  const phasesToRun = config.resolvedPhases.slice(startIndex);
  const noteTarget =
    args.from ??
    (args.resume ? phasesToRun.find((phase) => !state.isComplete(phase.name))?.name : phasesToRun[0]?.name);
  if (ctx.note) {
    const target = config.resolvedPhases.find((phase) => phase.name === noteTarget);
    if (!target) throw new Error('--note needs a phase to run; use --from to target a completed phase.');
    const hasAgentRepair = target.kind === 'gate' && target.repair?.some((repair) => repair.kind === 'agent');
    if (target.kind !== 'agent' && !hasAgentRepair) {
      throw new Error(`--note cannot target ${target.kind} phase "${target.name}" without an agent repair phase.`);
    }
    ctx.note = { ...ctx.note, targetPhase: target.name };
  }
  for (const [phaseIndex, phase] of phasesToRun.entries()) {
    const isFinalPhase = phaseIndex === phasesToRun.length - 1;
    const retryDisabledEvidence =
      phase.kind === 'evidence' &&
      !args.noEvidence &&
      latestEvidence(state.manifest.entries)?.reason === 'disabled-by-flag';
    const forcedFromPhase = args.resume && (args.from === phase.name || retryDisabledEvidence);
    if (args.resume && state.data.phases?.[phase.name]?.budgetExhausted && !forcedFromPhase) {
      const budget = budgetStatus(ctx);
      if (budget) {
        summary.stalled = await recordBudgetStall(ctx, phase, budget);
        break;
      }
      log(`\n── ${phase.name}: completed before budget exhaustion, finalizing`);
      await state.markComplete(phase.name, { ...state.data.phases[phase.name], budgetExhausted: false });
      summary.phases.push({ name: phase.name, ok: true });
      continue;
    }
    if (args.resume && state.isComplete(phase.name) && !forcedFromPhase) {
      log(`\n── ${phase.name}: already complete, skipping`);
      await recordManifest(ctx, manifestEntry(phase, ctx, { status: 'skipped' }));
      continue;
    }
    if (!ctx.dryRun) {
      const budget = budgetStatus(ctx);
      if (budget) {
        summary.stalled = await recordBudgetStall(ctx, phase, budget);
        break;
      }
    }
    if (!args.yes && !args.dryRun && !(phase.kind === 'evidence' && args.noEvidence)) {
      let refusedRequiredSkip = false;
      let skipPhase = false;
      while (true) {
        const answer = await confirm(`\nRun phase "${phase.name}"?`, { input: confirmInput, terminalOpener });
        if (answer === 'yes') break;
        if (answer === 'quit') {
          await recordManifest(ctx, manifestEntry(phase, ctx, { status: 'stalled' }));
          summary.stalled = {
            phase: phase.name,
            reason: refusedRequiredSkip ? 'required phase not run (skipped by user)' : 'stopped by user',
          };
          break;
        }
        if (phaseIsSkippable(phase)) {
          log(`  skipped ${phase.name}`);
          skipPhase = true;
          break;
        }
        refusedRequiredSkip = true;
        log(`  ${phase.name} is required and cannot be skipped; run it or quit.`);
      }
      if (summary.stalled) break;
      if (skipPhase) {
        await recordManifest(ctx, manifestEntry(phase, ctx, { status: 'skipped' }));
        continue;
      }
    }
    if (forcedFromPhase) {
      await invalidateFollowingPhaseState(state, config.resolvedPhases, phase.name, variables);
    }
    await state.enterPhase(phase.name);
    if (!phase.verdict) banner(phase.name);
    if (phase.kind === 'evidence') {
      if (ctx.dryRun) {
        log(`  ${args.noEvidence ? 'would skip (disabled-by-flag)' : 'agent will select scenarios at run time'}`);
        for (const [name, { description }] of Object.entries(config.evidence.scenarios)) {
          log(`  ${name}: ${description}`);
        }
        continue;
      }
      const { stalled } = await runEvidence(phase, ctx, variables, {
        disabled: Boolean(args.noEvidence),
        rerun: forcedFromPhase,
      });
      if (stalled) {
        summary.stalled = { phase: phase.name, reason: stalled };
        break;
      }
      await state.markComplete(phase.name);
      summary.phases.push({ name: phase.name, ok: true });
      continue;
    }
    let attestation;
    if ((phase.requiresCleanTree || phase.kind === 'publish') && !ctx.dryRun) {
      const pending = await ctx.git.status();
      if (pending) {
        log('  worktree is not clean; refusing to run this phase over uncommitted changes.');
        const sha = await ctx.git.revParse();
        await recordManifest(ctx, manifestEntry(phase, ctx, { inputSha: sha, outputSha: sha, status: 'stalled' }));
        summary.stalled = {
          phase: phase.name,
          reason: 'worktree has uncommitted changes; a publishing phase must run on a clean tree',
          output: pending,
        };
        break;
      }
      if (phase.kind === 'publish') {
        const currentSha = await ctx.git.revParse();
        attestation = publishingAttestation(state, currentSha);
        if (attestation?.reason) {
          log(`  ${attestation.reason}; refusing to publish.`);
          await recordManifest(
            ctx,
            manifestEntry(phase, ctx, {
              inputSha: currentSha,
              outputSha: currentSha,
              approvedSha: attestation.approvedSha,
              status: 'stalled',
            }),
          );
          summary.stalled = {
            phase: phase.name,
            reason: attestation.reason,
            output: `approved SHA: ${attestation.approvedSha ?? '(none)'}\ncurrent HEAD: ${attestation.currentSha}`,
          };
          break;
        }
        if (attestation?.evidenceCommit) {
          log(`  publishing approved SHA ${attestation.approvedSha} plus evidence commit ${currentSha}`);
        }
        if (attestation?.overridden) log('  publishing with unresolved review findings (override: repeated-blockers)');
      }
    }
    if (phase.kind === 'publish') {
      if (ctx.dryRun) {
        log(
          `  would push ${remote}/${branch} and create a ${ctx.config.publish.draft ? 'draft ' : ''}PR to ${baseBranch}`,
        );
        continue;
      }
      const expectedSha = await ctx.git.revParse();
      const approvedSha = attestation?.approvedSha ?? expectedSha;
      const result = await withRetries(
        phase,
        () => runPublish(phase, ctx, { remote, branch, base: baseBranch, approvedSha, expectedSha }),
        { failed: (attempt) => !attempt.ok },
      );
      await recordManifest(ctx, result.manifest);
      if (!result.ok) {
        summary.stalled = {
          phase: phase.name,
          reason: `publish failed: ${result.failure?.message ?? 'unverified publish result'}`,
        };
        break;
      }
      summary.prUrl = result.result.pullRequest.url;
      summary.pullRequest = result.result.pullRequest;
      await state.record({ prUrl: summary.prUrl, pullRequest: summary.pullRequest });
      await state.saveManifest({ prUrl: summary.prUrl, pullRequest: summary.pullRequest });
      await state.markComplete(phase.name);
      summary.phases.push({ name: phase.name, ok: true, prUrl: summary.prUrl, number: summary.pullRequest.number });
      continue;
    }
    if (phase.kind === 'gate') {
      if (ctx.dryRun) {
        log(`  would run: ${formatCommands(phase.commands ?? config.gate, phase.name)}`);
        continue;
      }
      if (phase.repair?.length) {
        const repaired = await runGateRepairLoop(phase, ctx, variables, operations);
        if (repaired.stalled) {
          if (!repaired.budgetStall) {
            await markStalledManifest(ctx, phase, repaired, state.manifest.entries.length - 1);
          }
          summary.stalled = {
            phase: repaired.stalledPhase ?? phase.name,
            reason: repaired.stalled,
            output: repaired.result.output,
          };
          break;
        }
        if (!repaired.result.ok) {
          summary.stalled = {
            phase: phase.name,
            reason: `gate failed: ${repaired.result.command}`,
            output: repaired.result.output,
          };
          break;
        }
      } else {
        const result = await runGateAttempt(phase, ctx, operations);
        if (!result.ok) {
          summary.stalled = { phase: phase.name, reason: `gate failed: ${result.command}`, output: result.output };
          break;
        }
      }
      if (isFinalPhase) {
        const budget = budgetStatus(ctx);
        if (budget) {
          summary.stalled = await recordBudgetStall(ctx, phase, budget);
          await markBudgetExhaustedComplete(state, phase);
          break;
        }
      }
      await state.markComplete(phase.name);
      summary.phases.push({ name: phase.name, ok: true });
      continue;
    }
    if (phase.verdict) {
      const manifestStart = state.manifest.entries.length;
      const result = await runVerdictLoop(phase, ctx, variables, operations);
      summary.phases.push({ name: phase.name, rounds: result.rounds, verdict: result.verdict });
      if (result.stalled) {
        if (!result.budgetStall) await markStalledManifest(ctx, phase, result, manifestStart);
        summary.stalled = {
          phase: result.stalledPhase ?? phase.name,
          reason: result.stalled,
          findings: result.findings,
          rounds: result.rounds,
          output: result.output,
        };
        break;
      }
      if (result.override === 'repeated-blockers') {
        await recordJudgeEntry(recordManifest, ctx, {
          ...manifestEntry(phase, ctx, { inputSha: result.sha, outputSha: result.sha }),
          role: 'review-override',
          round: result.rounds,
          status: 'completed',
          reason: result.override,
          findings: result.unresolved,
        });
        await state.record({ unresolvedFindings: result.unresolved });
        variables.UNRESOLVED_FINDINGS = formatFindings(result.unresolved);
      } else if (result.verdict === APPROVED && !ctx.dryRun && state.data.unresolvedFindings?.length) {
        await state.record({ unresolvedFindings: [] });
        variables.UNRESOLVED_FINDINGS = formatFindings([]);
      }
      if (isFinalPhase) {
        const budget = budgetStatus(ctx);
        if (budget) {
          summary.stalled = await recordBudgetStall(ctx, phase, budget);
          await markBudgetExhaustedComplete(state, phase, { rounds: result.rounds });
          break;
        }
      }
      await state.markComplete(phase.name, { rounds: result.rounds });
      continue;
    }
    const headBefore = await phaseHeadBefore(phase, ctx);
    if (!ctx.dryRun && args.resume && requiresCommitBaseline(phase) && !forcedFromPhase) {
      const stalledReason = await codePhasePostcondition(phase, ctx, { headBefore });
      if (!stalledReason) {
        const outputSha = await ctx.git.revParse();
        log(`  ${phase.name} already satisfies its commit postcondition; skipping agent on resume`);
        await recordManifest(
          ctx,
          manifestEntry(phase, ctx, {
            inputSha: headBefore,
            outputSha,
            status: 'completed',
          }),
        );
        await state.markComplete(phase.name);
        summary.phases.push({ name: phase.name, ok: true });
        continue;
      }
    }
    const agentVariables =
      phase.prompt === 'pr-description' || hasPostcondition(phase, 'pr-description-valid')
        ? {
            ...variables,
            EVIDENCE_SUMMARY:
              evidenceMarkdown(latestEvidence(state.manifest.entries, latestApprovedReview(state)?.sha)) || '(none)',
          }
        : variables;
    const result = await withRetries(phase, () => runAgent(phase, ctx, agentVariables));
    const stalledReason = result.repositoryChange || (await codePhasePostcondition(phase, ctx, { headBefore }));
    if (stalledReason) {
      log(`  ${stalledReason}`);
      await recordManifest(ctx, { ...result.manifest, status: 'stalled' });
      summary.stalled = { phase: phase.name, reason: stalledReason };
      break;
    }
    await recordManifest(ctx, result.manifest);
    if (isFinalPhase) {
      const budget = budgetStatus(ctx);
      if (budget) {
        summary.stalled = await recordBudgetStall(ctx, phase, budget);
        await markBudgetExhaustedComplete(state, phase);
        break;
      }
    }
    await state.markComplete(phase.name);
    summary.phases.push({ name: phase.name, ok: true });
  }
  if (ctx.dryRun) return;
  if (summary.stalled) {
    if (!/stopped by user|skipped by user/.test(summary.stalled.reason ?? '')) {
      const outcome = await recordRunIncident(ctx, {
        phase: summary.stalled.phase ?? state.data.currentPhase,
        reason: summary.stalled.reason,
        output: summary.stalled.output,
        findings: summary.stalled.findings,
        kind: 'stall',
        taskFile: summary.taskFile ?? state.data.taskFile,
      });
      if (outcome?.error) log(`  decision hook: ${outcome.error}`);
    }
  } else {
    const outcome = await recordRunResolution(ctx, { outcome: 'resolved', reason: 'run completed' });
    if (outcome?.error) log(`  decision hook: ${outcome.error}`);
  }
}
