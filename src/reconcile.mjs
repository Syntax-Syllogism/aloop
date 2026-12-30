/**
 * Learn how runs ended. A run's `status` says how aloop stopped; its pull
 * request says what happened to the work afterwards. Reconcile reads the second
 * and records it beside the first as `state.outcome`, never over it.
 *
 * A branch name alone never proves that a pull request carried a run's work:
 * the match needs the recorded PR URL or the run's own commits.
 */

import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { operationalContext } from './operational-context.mjs';
import { recordRunResolution } from './decision-hook.mjs';
import { GitFacade } from './git.mjs';
import { resolveBackend } from './publish.mjs';
import { readRun } from './run-read.mjs';
import { RunState, slugFor } from './state.mjs';

export const DEFAULT_ABANDON_DAYS = 14;
export const FINDING_LINE_WINDOW = 5;
const CONCURRENCY = 4;
const DAY_MS = 24 * 60 * 60 * 1000;
const REQUEST_ORDER = { MERGED: 0, OPEN: 1, CLOSED: 2 };

// --- What the run produced --------------------------------------------------

const commitKey = (epochSeconds, subject) => `${epochSeconds}\0${subject}`;

/** Git's `%s`: the first paragraph of the message joined into one line. */
function subjectOf(message) {
  return String(message)
    .trim()
    .split(/\r?\n\s*\r?\n/)[0]
    .replace(/\s*\r?\n\s*/g, ' ');
}

async function attempt(work, fallback = null) {
  try {
    return await work();
  } catch {
    return fallback;
  }
}

/** Commits the run's phases added, and the last one it left the branch on. */
async function runCommits(git, manifest, baseSha) {
  const changes = (manifest.phases ?? []).filter(
    (entry) => entry.inputSha && entry.outputSha && entry.inputSha !== entry.outputSha,
  );
  const shas = new Set();
  for (const { inputSha, outputSha } of changes) {
    const range = ['rev-list', '--no-merges', '--first-parent', `${inputSha}..${outputSha}`];
    const listed =
      (baseSha ? await attempt(() => git.output([...range, `^${baseSha}`])) : null) ??
      (await attempt(() => git.output(range), outputSha));
    for (const sha of listed.split('\n').filter(Boolean)) shas.add(sha);
  }
  /** @type {{sha: string, key: string | null, superseded?: boolean}[]} */
  const list = [];
  for (const sha of shas) {
    const line = await attempt(() => git.output(['show', '-s', '--format=%at%x00%s', sha]));
    const [epoch, subject] = line?.split('\0') ?? [];
    list.push({ sha, key: line ? commitKey(Number(epoch), subject) : null });
  }
  const last = changes.at(-1)?.outputSha;
  const finalSha = shas.has(last) ? last : null;
  if (finalSha) await markSuperseded(git, list, finalSha);
  return { list, finalSha };
}

/**
 * An amend or rebase inside the run leaves the earlier copy of a commit behind
 * under the same author time and subject. Mark the copies the run did not end on.
 */
async function markSuperseded(git, list, finalSha) {
  const byKey = new Map();
  for (const commit of list) {
    if (commit.key) byKey.set(commit.key, [...(byKey.get(commit.key) ?? []), commit]);
  }
  for (const copies of byKey.values()) {
    if (copies.length < 2) continue;
    const kept = [];
    for (const commit of copies) kept.push(await isAncestor(git, commit.sha, finalSha));
    if (!kept.includes(true)) continue;
    copies.forEach((commit, index) => {
      commit.superseded = !kept[index];
    });
  }
}

async function hasCommit(git, sha) {
  return (
    Boolean(sha) && (await attempt(async () => Boolean(await git.run(['cat-file', '-e', `${sha}^{commit}`])), false))
  );
}

async function isAncestor(git, sha, ref) {
  return attempt(async () => Boolean(await git.run(['merge-base', '--is-ancestor', sha, ref])), false);
}

// --- Matching a pull request to a run ---------------------------------------

/**
 * How strongly `request` holds the run's commits: `commit-sha` (the run's last
 * commit, or all of them, by SHA), `rebased-commits` (all of them, some only by
 * author time and subject), `partial`, or `none`.
 */
export function matchCommits(run, request, requestCommits) {
  // Each pull request commit vouches for one run commit: exact SHAs claim theirs
  // first, then author time and subject share out what is left.
  const unclaimed = new Map(requestCommits.map((commit) => [commit.sha, commit]));
  const unmatched = run.list.filter(({ sha }) => !unclaimed.delete(sha));
  const spare = new Map();
  for (const { authoredAt, message } of unclaimed.values()) {
    if (!authoredAt) continue;
    const key = commitKey(Math.floor(Date.parse(authoredAt) / 1000), subjectOf(message));
    spare.set(key, (spare.get(key) ?? 0) + 1);
  }
  // A superseded copy is not work the pull request has to hold.
  const required = run.list.filter((commit) => !commit.superseded);
  const total = required.length;
  const shas = new Set(requestCommits.map((commit) => commit.sha));
  if (run.finalSha && (shas.has(run.finalSha) || request.headRefOid === run.finalSha)) {
    return { method: 'commit-sha', runCommits: total, matched: total, missing: [] };
  }
  const missing = unmatched.filter(({ key, superseded }) => {
    if (superseded) return false;
    const left = key ? spare.get(key) : 0;
    if (!left) return true;
    spare.set(key, left - 1);
    return false;
  });
  const matched = total - missing.length;
  let method = 'none';
  if (matched) method = missing.length ? 'partial' : 'rebased-commits';
  if (method === 'rebased-commits' && required.every(({ sha }) => shas.has(sha))) method = 'commit-sha';
  return { method, runCommits: total, matched, missing: missing.map(({ sha }) => sha) };
}

// --- Findings a merged run was still carrying -------------------------------

/** The blocking findings still open when the run stopped, or null. */
export function outstandingFindings(state, manifest) {
  // One reviewer's verdict in a group is not the round's verdict.
  const reviews = (manifest.phases ?? []).filter(
    (entry) => entry.verdict?.verdict && (!entry.reviewGroup || entry.aggregate),
  );
  const latest = reviews.at(-1);
  const pending = Object.values(state.pendingRepairs ?? {}).findLast((item) => item?.verdict?.blocking?.length);
  if (state.unresolvedFindings?.length) {
    return { findings: state.unresolvedFindings, reviewedSha: latest?.outputSha ?? pending?.reviewedSha ?? null };
  }
  if (latest?.verdict.verdict === 'APPROVED') return null;
  if (pending) return { findings: pending.verdict.blocking, reviewedSha: pending.reviewedSha ?? null };
  if (state.stalled?.findings?.length) {
    return { findings: state.stalled.findings, reviewedSha: latest?.outputSha ?? null };
  }
  // With no repair phase nothing is owed and the stall lists nothing, so only
  // the review's own record holds its blockers.
  if (latest?.verdict.verdict === 'CHANGES_REQUESTED' && latest.verdict.blocking?.length) {
    return { findings: latest.verdict.blocking, reviewedSha: latest.verdict.sha ?? latest.outputSha ?? null };
  }
  return null;
}

function findingPath(file, worktree) {
  let path = String(file).replaceAll('\\', '/');
  const root = worktree ? `${String(worktree).replaceAll('\\', '/')}/` : null;
  if (root && path.startsWith(root)) path = path.slice(root.length);
  return path.replace(/^\.\//, '').replace(/:\d+(?::\d+)?$/, '');
}

/** True when a `-U0` diff changes old-side lines within the window around `line`. */
export function diffTouches(diff, line, window = FINDING_LINE_WINDOW) {
  return [...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+/gm)].some((match) => {
    const start = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    return start <= line + window && start + Math.max(count, 1) - 1 >= line - window;
  });
}

/**
 * Only an untouched file can be judged mechanically (`unfixed`). Any change to
 * it is `unclear`: whether it answers the finding takes a reader. Nothing is
 * ever reported as fixed.
 */
async function judgeFinding(git, finding, { reviewedSha, mergedSha, worktree }) {
  const unclear = (reason) => ({ status: 'unclear', reason });
  if (!finding.file) return unclear('the finding names no file');
  if (!mergedSha) return unclear('the merged commit is not available locally; fetch it and rerun with --refresh');
  if (!(await hasCommit(git, reviewedSha))) return unclear('the reviewed commit is not available locally');
  const path = findingPath(finding.file, worktree);
  const blob = (sha) => attempt(() => git.output(['rev-parse', '--verify', '--quiet', `${sha}:${path}`]));
  const before = await blob(reviewedSha);
  const after = await blob(mergedSha);
  if (!before) return unclear('the named file did not exist in the reviewed commit');
  if (!after) return unclear('the named file was removed or renamed in the merged result');
  if (before === after) {
    return {
      status: 'unfixed',
      reason: 'the named file merged exactly as reviewed; a fix elsewhere or outside the code is not detected',
    };
  }
  const line = Number(finding.line);
  if (!Number.isInteger(line) || line < 1) return unclear('the file changed after the review');
  const diff = await attempt(
    () => git.output(['diff', '-U0', '--no-ext-diff', '--no-textconv', reviewedSha, mergedSha, '--', path]),
    '',
  );
  return unclear(
    diffTouches(diff, line)
      ? `lines near ${line} changed after the review`
      : `the file changed after the review, but not within ${FINDING_LINE_WINDOW} lines of line ${line}`,
  );
}

async function checkFindings(git, run, mergedCandidates) {
  const outstanding = outstandingFindings(run.state, run.manifest);
  if (!outstanding) return null;
  let mergedSha = null;
  for (const sha of mergedCandidates) {
    if (await hasCommit(git, sha)) {
      mergedSha = sha;
      break;
    }
  }
  const context = { reviewedSha: outstanding.reviewedSha, mergedSha, worktree: run.summary.worktree };
  const items = [];
  for (const finding of outstanding.findings) {
    items.push({
      file: finding.file ?? null,
      line: finding.line ?? null,
      issue: finding.issue ?? finding.summary ?? '',
      ...(await judgeFinding(git, finding, context)),
    });
  }
  return { reviewedSha: outstanding.reviewedSha, mergedSha, items };
}

// --- One run ----------------------------------------------------------------

async function branchGone(git, remote, branch) {
  if (await git.localBranchExists(branch)) return false;
  // A failed lookup (offline, no access) is not evidence that the branch is gone.
  return attempt(async () => !(await git.output(['ls-remote', '--heads', remote, branch])), false);
}

async function findRequest(context, run, commits, remote) {
  const { backend } = context;
  const recorded = run.summary.prUrl;
  const listed = await backend.listRequests(
    recorded ? { remote, url: recorded } : { remote, branch: run.summary.branch },
  );
  const candidates = [];
  for (const request of listed) {
    const match = matchCommits(commits, request, await backend.requestCommits({ remote, ...request }));
    const strong = match.method === 'commit-sha' || match.method === 'rebased-commits';
    if (recorded || strong) {
      candidates.push({ request, match: { by: recorded ? 'pr-url' : match.method, commits: match } });
    }
  }
  candidates.sort(
    (a, b) => REQUEST_ORDER[a.request.state] - REQUEST_ORDER[b.request.state] || b.request.number - a.request.number,
  );
  return { found: candidates[0] ?? null, listed };
}

async function evaluateRun(context, run) {
  const { git, config, now, abandonAfterDays } = context;
  const { summary, state, manifest } = run;
  if (!summary.branch) return { detail: 'the run recorded no branch' };

  const snapshot = await attempt(async () => JSON.parse(await readFile(join(summary.runDir, 'snapshot.json'), 'utf8')));
  const remote = snapshot?.resolvedConfig?.remote ?? config.remote ?? (await git.defaultRemote()) ?? 'origin';
  const commits = await runCommits(git, manifest, snapshot?.baseSha);
  const { found, listed } = await findRequest(context, run, commits, remote);
  const reconciledAt = now().toISOString();

  if (found) {
    const { request, match } = found;
    if (request.state === 'OPEN') return { open: true, detail: `pull request is still open: ${request.url}` };
    const merged = request.state === 'MERGED';
    const findings = merged ? await checkFindings(git, run, [request.mergeCommitSha, request.headRefOid]) : null;
    return {
      outcome: {
        state: merged ? 'merged' : 'closed',
        reconciledAt,
        reason: `pull request #${request.number} ${merged ? 'merged' : 'closed without merging'}`,
        pr: {
          url: request.url,
          number: request.number,
          base: request.baseRefName,
          headSha: request.headRefOid,
          mergeCommit: request.mergeCommitSha ?? null,
          mergedAt: request.mergedAt ?? null,
          closedAt: request.closedAt ?? null,
        },
        match,
        ...(findings ? { findings } : {}),
      },
    };
  }

  const baseRef = summary.baseBranch ? `refs/remotes/${remote}/${summary.baseBranch}` : null;
  if (commits.finalSha && baseRef && (await isAncestor(git, commits.finalSha, baseRef))) {
    const baseSha = await git.revParse(baseRef);
    const findings = await checkFindings(git, run, [baseSha]);
    const landed = commits.list.filter((commit) => !commit.superseded).length;
    return {
      outcome: {
        state: 'merged',
        reconciledAt,
        reason: `the run's commits are on ${remote}/${summary.baseBranch} without a matching pull request`,
        pr: null,
        match: {
          by: 'base-ancestor',
          commits: { runCommits: landed, matched: landed, missing: [] },
        },
        ...(findings ? { findings } : {}),
      },
    };
  }

  if (listed.length) {
    const numbers = listed.map(({ number, state: prState }) => `#${number} ${prState}`).join(', ');
    return { detail: `branch has pull request(s) that do not contain this run's commits: ${numbers}` };
  }
  if (summary.status === 'completed') return { detail: 'no pull request found' };

  const idleSince = Date.parse(state.updatedAt ?? state.startedAt ?? '');
  const idleDays = Math.floor((now().getTime() - idleSince) / DAY_MS);
  if (!(idleDays >= abandonAfterDays)) return { detail: 'no pull request yet; the run is recent' };
  const cancelled = summary.status === 'cancelled';
  if (!cancelled && !(await branchGone(git, remote, summary.branch))) {
    return { detail: 'no pull request, and the branch still exists' };
  }
  return {
    outcome: {
      state: 'abandoned',
      reconciledAt,
      reason: `no pull request, ${cancelled ? 'run cancelled' : 'branch deleted'}, idle ${idleDays} days`,
      pr: null,
      match: null,
    },
  };
}

// --- All runs ---------------------------------------------------------------

async function mapLimit(items, limit, work) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        results[index] = await work(items[index]);
      }
    }),
  );
  return results;
}

const NOT_WRITTEN = { applied: false, detail: 'the run changed or was locked; not written' };

/** Close any open decision-hook incidents for the run, then write its outcome. */
async function applyOutcome(context, run, outcome) {
  const data = await RunState.recordOutcome(run.summary.runDir, outcome, run.state, {
    // Under the run lock, so a resume cannot open an incident that this closes.
    // Before the write: a run with an outcome is skipped from then on.
    async beforeWrite(current) {
      const resolution = await recordRunResolution(
        {
          config: context.config,
          // The hook names the repository from the run's own record of it.
          state: { dir: run.summary.runDir, data: { repoRoot: context.repoRoot, ...current } },
        },
        { outcome: outcome.state === 'merged' ? 'resolved' : 'abandoned', reason: `reconciled: ${outcome.reason}` },
      );
      if (resolution.error) throw new Error(`decision hook: ${resolution.error}`);
    },
  });
  return data ? { applied: true } : NOT_WRITTEN;
}

/** A recorded ending no longer holds once the run's pull request is open again. */
async function clearOutcome(run) {
  const data = await RunState.recordOutcome(run.summary.runDir, null, run.state);
  return data ? { applied: true } : NOT_WRITTEN;
}

/** Add one run's write to its result, so that a failure stays that run's own. */
async function written(result, run, write) {
  try {
    return { ...result, ...(await write()) };
  } catch (error) {
    // `aloop clean` can remove a run while its pull request is being looked up.
    if (error.code === 'ENOENT' && !existsSync(join(run.summary.runDir, 'state.json'))) {
      return { name: result.name, slug: result.slug, status: result.status, skipped: 'removed' };
    }
    return { ...result, applied: false, error: error.message.split('\n')[0] };
  }
}

/** Run directories, without parsing them: one bad file must cost only its own run. */
async function runSlugs(runsDir) {
  let entries;
  try {
    entries = await readdir(runsDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isDirectory() && existsSync(join(runsDir, entry.name, 'state.json')))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

/** Evaluate one listed run as it is now, which may be later than it was listed. */
async function reconcileRun(context, runsDir, slug, { apply, refresh }) {
  const unread = { name: slug, slug, status: 'unknown', prUrl: null };
  let run;
  try {
    run = await readRun(runsDir, slug);
  } catch (error) {
    return { ...unread, error: error.message.split('\n')[0] };
  }
  if (!run) return { ...unread, skipped: 'removed' };
  const { summary, state } = run;
  context.updated.set(slug, summary.updatedAt ?? summary.startedAt ?? '');
  const result = { name: summary.name, slug: summary.slug, status: summary.status, prUrl: summary.prUrl };
  if (summary.status === 'running') return { ...result, skipped: 'active' };
  if (state.outcome && !refresh) return { ...result, skipped: 'reconciled', outcome: state.outcome };
  let evaluated;
  try {
    evaluated = await evaluateRun(context, run);
  } catch (error) {
    // A failed lookup says nothing about the run; what is recorded stays.
    return { ...result, error: error.message.split('\n')[0] };
  }
  const { open, ...found } = evaluated;
  if (open && state.outcome) {
    const stale = { ...result, ...found, clears: state.outcome.state };
    return apply ? written(stale, run, () => clearOutcome(run)) : stale;
  }
  if (!found.outcome || !apply) return { ...result, ...found };
  return written({ ...result, ...found }, run, () => applyOutcome(context, run, found.outcome));
}

/**
 * Preview, or with `apply` record, how each run ended.
 * @param {{cwd?: string, configPath?: string, names?: string[], apply?: boolean, refresh?: boolean,
 *   abandonAfterDays?: number, now?: () => Date}} [options]
 */
export async function reconcileRuns(options = {}) {
  const {
    cwd = process.cwd(),
    configPath,
    names = [],
    apply = false,
    refresh = false,
    abandonAfterDays = DEFAULT_ABANDON_DAYS,
    now = () => new Date(),
  } = options;
  const operational = await operationalContext(cwd, configPath);
  const { config, repoRoot, runsDir } = operational;
  const git = new GitFacade(repoRoot);
  const backend = resolveBackend(/** @type {any} */ (config).publish?.backend, repoRoot, git);
  if (typeof backend.listRequests !== 'function' || typeof backend.requestCommits !== 'function') {
    throw new Error(
      'aloop reconcile needs a publish backend with listRequests and requestCommits; ' +
        'of the built-in backends only GitHub has them.',
    );
  }

  let slugs = await runSlugs(runsDir);
  if (names.length) {
    const wanted = names.map((name) => {
      const slug = slugFor(name);
      if (!slugs.includes(slug)) throw new Error(`Run "${name}" was not found in ${runsDir}.`);
      return slug;
    });
    slugs = [...new Set(wanted)];
  }

  const context = {
    config,
    repoRoot,
    git,
    backend,
    now,
    abandonAfterDays,
    /** @type {Map<string, string>} */
    updated: new Map(),
  };
  const runs = await mapLimit(slugs, CONCURRENCY, (slug) => reconcileRun(context, runsDir, slug, { apply, refresh }));
  // Most recently updated first, as `aloop list` orders them.
  runs.sort((a, b) => (context.updated.get(b.slug) ?? '').localeCompare(context.updated.get(a.slug) ?? ''));

  return { dryRun: !apply, runsDir, runs };
}
