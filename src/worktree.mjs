import { mkdir, realpath, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

async function directoryExists(path) {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function canonicalPath(path) {
  return realpath(path).catch(() => resolve(path));
}

/** Compare two paths after resolving symlinks and Windows 8.3 short names. */
export async function samePath(a, b) {
  if (resolve(a) === resolve(b)) return true;
  return (await canonicalPath(a)) === (await canonicalPath(b));
}

export async function assertCleanCheckout(git, repoRoot) {
  const dirty = await git.status(['--untracked-files=all']);
  if (dirty) {
    throw new Error(
      `--no-worktree needs a clean checkout; uncommitted changes in ${repoRoot}:\n${dirty}\nCommit or stash them, or run with worktrees.`,
    );
  }
}

async function ensureRunBranch(git, repoRoot, branch, { resume = false, base = undefined } = {}) {
  const current = await git.currentBranchOrNull();
  if (resume && current === branch && (await git.localBranchExists(branch))) return false;
  await assertCleanCheckout(git, repoRoot);
  const exists = await git.localBranchExists(branch);
  if (resume && !exists) throw new Error(`Run branch "${branch}" no longer exists.`);
  if (current !== branch || !exists) await git.switchBranch(branch, { create: !exists, base });
  return !exists;
}

export async function resumedWorktree(git, repoRoot, branch, savedPath, { dryRun = false } = {}) {
  if (!savedPath) return null;
  if (await samePath(savedPath, repoRoot)) {
    if (await directoryExists(savedPath)) {
      if (!dryRun) await ensureRunBranch(git, repoRoot, branch, { resume: true });
      return resolve(savedPath);
    }
  } else {
    const registeredPath = await git.worktreePath(branch);
    if (registeredPath && (await directoryExists(registeredPath))) return registeredPath;
  }
  throw new Error(
    `Saved worktree "${savedPath}" for branch "${branch}" is unavailable. Restore it or re-register it with git worktree before resuming.`,
  );
}

export async function planWorktree(git, config, slug, branch, repoRoot) {
  if (!config.worktrees) return { worktree: repoRoot, willCreate: false };
  const root = config.worktreeRoot
    ? resolve(repoRoot, config.worktreeRoot)
    : join(dirname(repoRoot), '.loop-worktrees');
  const existing = await git.worktreePath(branch);
  if (existing) return { worktree: existing, willCreate: false };
  return { worktree: join(root, slug), willCreate: true };
}

export async function setupWorktree(git, config, slug, branch, repoRoot, baseBranch, { resume = false } = {}) {
  if (!config.worktrees) {
    const created = await ensureRunBranch(git, repoRoot, branch, { resume, base: baseBranch });
    return { worktree: repoRoot, created, worktreeCreated: false };
  }
  const plan = await planWorktree(git, config, slug, branch, repoRoot);
  if (!plan.willCreate) return { worktree: plan.worktree, created: false, worktreeCreated: false };
  await mkdir(dirname(plan.worktree), { recursive: true });
  const result = await git.addWorktree(plan.worktree, branch, baseBranch);
  return { worktree: plan.worktree, created: result.created, worktreeCreated: true };
}
