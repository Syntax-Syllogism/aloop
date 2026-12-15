import { mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { GitFacade } from './git.mjs';
import { operationalContext } from './operational-context.mjs';
import { resolveBackend } from './publish.mjs';
import { listRunsIn, readRun } from './run-read.mjs';
import { RunLockedError, RunState } from './state.mjs';

function ageTimestamp(run) {
  return Date.parse(run.updatedAt ?? run.startedAt ?? '') || 0;
}

async function removeRunDirectory(runsDir, runDir) {
  // Keep the lock in place until the original directory is detached. A
  // recursive delete can remove the lock before it finishes removing state.
  const trash = await mkdtemp(join(runsDir, '.clean-'));
  try {
    await rename(runDir, join(trash, 'run'));
  } finally {
    await rm(trash, { recursive: true, force: true });
  }
}

async function cleanWorktreePath(path) {
  const absolute = resolve(path.replace(/^~[/\\]/, () => `${homedir()}/`));
  try {
    return { path: await realpath(absolute), exists: true };
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return { path: absolute, exists: false };
  }
}

async function cleanWorktree(run, context, registered, protectedPaths, force) {
  if (!run.worktree || !run.worktreeCreated) return 'none';
  const { path, exists } = await cleanWorktreePath(run.worktree);
  if (protectedPaths.has(path)) return 'none';
  if (!exists) return 'missing';
  const registeredPath = registered.get(path);
  if (!registeredPath) return 'unregistered-dir';

  const git = new GitFacade(path);
  if (!force && (await git.isDirty(['--untracked-files=normal']))) {
    const error = new Error('Worktree has uncommitted changes. Commit, stash, or rerun with --force.');
    throw Object.assign(error, { code: 'dirty-worktree' });
  }
  await context.rootGit.removeWorktree(registeredPath, { force });
  registered.delete(path);
  return 'removed';
}

function cleanBranchRemover({ rootGit, config }, onWarning) {
  let remoteLookup;
  let forgeLookup;
  let warned = false;

  async function checkForge(remote) {
    if (!remote) throw new Error('No Git remote is configured.');
    const backend = resolveBackend(config.publish?.backend, rootGit.cwd, rootGit);
    if (typeof backend.mergedRequests !== 'function') {
      throw new Error('The configured publish backend does not support merge lookups.');
    }
    await backend.precheck({ remote });
    return backend;
  }

  return async (run) => {
    const { branch } = run;
    const base = run.baseBranch ?? config.baseBranch;
    if (!branch || branch === base || branch === config.baseBranch) return { branch: 'skipped' };
    if (!(await rootGit.localBranchExists(branch))) return { branch: 'kept-missing' };
    if (await rootGit.worktreePath(branch)) return { branch: 'kept-checked-out' };

    const ref = `refs/heads/${branch}`;
    const tip = await rootGit.revParse(ref);
    let merged = await rootGit.isAncestor(tip, `refs/heads/${base}`);
    if (!merged) {
      try {
        const remote = config.remote ?? (await (remoteLookup ??= rootGit.defaultRemote()));
        merged = Boolean(remote && (await rootGit.isAncestor(tip, `refs/remotes/${remote}/${base}`)));
        if (!merged) {
          const backend = await (forgeLookup ??= checkForge(remote));
          const requests = await backend.mergedRequests({ remote, branch, base });
          for (const { state, baseRefName, headRefOid } of requests ?? []) {
            if (state !== 'MERGED' || baseRefName !== base || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(headRefOid)) {
              continue;
            }
            if (tip === headRefOid.toLowerCase() || (await rootGit.isAncestor(tip, headRefOid))) {
              merged = true;
              break;
            }
          }
        }
      } catch (error) {
        const branchReason = String(error?.message ?? error)
          .split(/\r?\n/, 1)[0]
          .slice(0, 300);
        if (!warned) {
          onWarning(`Warning: merge lookup failed. Branches without merge confirmation will be kept. ${branchReason}`);
        }
        warned = true;
        return { branch: 'kept-unmerged', branchReason };
      }
    }
    if (!merged) return { branch: 'kept-unmerged' };
    if ((await rootGit.revParse(ref)) !== tip) {
      return { branch: 'kept-unmerged', branchReason: 'The branch tip changed during cleanup.' };
    }
    await rootGit.deleteBranch(branch);
    return { branch: 'deleted' };
  };
}

export async function cleanRuns(options = {}) {
  const {
    cwd = process.cwd(),
    configPath,
    olderThanDays = 30,
    dryRun = false,
    yes = false,
    force = false,
    branches = false,
    onWarning = console.warn,
  } = /** @type {any} */ (options);
  const context = await operationalContext(cwd, configPath);
  const runs = await listRunsIn(context.runsDir);
  const cutoff = Date.now() - olderThanDays * 24 * 60 * 60 * 1000;
  const candidates = runs.filter((run) => run.status === 'completed' && ageTimestamp(run) <= cutoff);
  const previewOnly = dryRun || !yes;
  const removed = [];
  const errors = [];
  const details = /** @type {{name: string, worktree: string, branch: string, branchReason?: string}[]} */ ([]);

  if (!previewOnly && candidates.length) {
    const registered = new Map();
    const protectedPaths = new Set([(await cleanWorktreePath(context.repoRoot)).path]);
    const worktrees = await context.rootGit.worktreeList();
    for (const { path } of worktrees) {
      registered.set((await cleanWorktreePath(path)).path, path);
    }
    if (worktrees.length) protectedPaths.add((await cleanWorktreePath(worktrees[0].path)).path);

    const candidateSlugs = new Set(candidates.map((run) => run.slug));
    const retainedPaths = new Set();
    for (const run of runs) {
      if (run.worktree && !candidateSlugs.has(run.slug)) {
        retainedPaths.add((await cleanWorktreePath(run.worktree)).path);
      }
    }

    const locks = new Map();
    const eligible = [];
    try {
      for (const run of candidates) {
        let current;
        let skip;
        try {
          const token = await RunState.acquireLock(run.runDir, run.runId, undefined, { recover: false });
          locks.set(run.runDir, token);
          current = await readRun(context.runsDir, run.slug, { ignoreOwnerToken: token.token });
          if (current?.lock.active || current?.lock.activeProcess?.container) {
            skip = 'skipped (locked)';
          } else if (
            current?.summary.status !== 'completed' ||
            current.summary.runId !== run.runId ||
            ageTimestamp(current.summary) > cutoff
          ) {
            skip = 'skipped (changed)';
          }
        } catch (error) {
          if (error instanceof RunLockedError) skip = 'skipped (locked)';
          else if (error.code === 'ENOENT') skip = 'skipped (changed)';
          else {
            errors.push({ name: run.name, error: error.message, code: 'error' });
            skip = 'skipped';
          }
        }
        if (skip) {
          const path = current?.summary.worktree ?? run.worktree;
          if (path) retainedPaths.add((await cleanWorktreePath(path)).path);
          details.push({ name: run.name, worktree: skip, branch: 'skipped' });
        } else {
          eligible.push(current.summary);
        }
      }

      const outcomes = [];
      for (const run of eligible) {
        try {
          if (run.worktreeCreated && run.worktree && retainedPaths.has((await cleanWorktreePath(run.worktree)).path)) {
            details.push({ name: run.name, worktree: 'retained', branch: 'skipped' });
            continue;
          }
          outcomes.push({ run, worktree: await cleanWorktree(run, context, registered, protectedPaths, force) });
        } catch (error) {
          outcomes.push({ run, error });
        }
      }

      let pruneError;
      const needsPrune = (worktree) => worktree === 'missing' || worktree === 'unregistered-dir';
      if (outcomes.some(({ worktree }) => needsPrune(worktree))) {
        try {
          await context.rootGit.pruneWorktrees();
        } catch (error) {
          pruneError = error;
        }
      }

      const removeBranch = cleanBranchRemover(context, onWarning);
      for (const { run, worktree, error: worktreeError } of outcomes) {
        try {
          if (worktreeError) throw worktreeError;
          if (pruneError && needsPrune(worktree)) throw pruneError;
          await removeRunDirectory(context.runsDir, run.runDir);
        } catch (error) {
          const code = error.code === 'dirty-worktree' ? error.code : 'error';
          errors.push({ name: run.name, error: error.message, code });
          continue;
        }
        removed.push(run.name);
        const detail = { name: run.name, worktree, branch: 'skipped' };
        details.push(detail);
        if (branches) {
          try {
            Object.assign(detail, await removeBranch(run));
          } catch (error) {
            errors.push({
              name: run.name,
              error: `Run removed, but branch cleanup failed: ${error.message}`,
              code: 'error',
            });
          }
        }
      }
    } finally {
      await Promise.all([...locks].map(([runDir, token]) => RunState.releaseLock(runDir, token)));
    }
  }

  return {
    olderThanDays,
    cutoff: new Date(cutoff).toISOString(),
    dryRun: previewOnly,
    candidates,
    removed,
    errors,
    details,
    force,
    branches,
  };
}
