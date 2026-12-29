import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { processIdentity } from './process-identity.mjs';

let warnedLegacyIdentity = false;

function warnLegacyIdentity() {
  if (warnedLegacyIdentity) return;
  warnedLegacyIdentity = true;
  console.warn('Warning: A saved run process has no recorded identity. Using legacy PID-only liveness checks.');
}

/** @param {string | null | undefined} identity */
export function hasUnverifiedProcessIdentity(identity) {
  // Pre-microsecond Darwin records cannot safely identify a process for signaling.
  return (
    identity === null ||
    (process.platform === 'darwin' && typeof identity === 'string' && identity.startsWith('darwin:'))
  );
}

export function pidExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/**
 * @param {number | undefined} pid
 * @param {string | null} [recordedIdentity]
 * @param {{ probe?: (pid: number) => string | null, probeFailureMeansAlive?: boolean }} [options]
 *   `probeFailureMeansAlive` is for lock checks: a timed-out PowerShell probe on a
 *   busy Windows host must not hand a live run's lock to another run. Never set
 *   it before signaling a process, where a reused PID must not be targeted.
 */
export function isProcessAlive(
  pid,
  recordedIdentity,
  { probe = processIdentity, probeFailureMeansAlive = false } = {},
) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (recordedIdentity !== undefined && !hasUnverifiedProcessIdentity(recordedIdentity)) {
    if (typeof recordedIdentity !== 'string') return false;
    const current = probe(pid);
    // No identity means the process exited or the probe failed.
    if (current === null) return probeFailureMeansAlive && pidExists(pid);
    return current === recordedIdentity;
  }
  if (recordedIdentity === undefined) warnLegacyIdentity();
  return pidExists(pid);
}

export function isProcessGroupAlive(groupId) {
  if (process.platform === 'win32' || !Number.isInteger(groupId) || groupId <= 0 || groupId === process.pid)
    return false;
  try {
    process.kill(-groupId, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

export function isActiveProcessAlive(activeProcess, { probe = processIdentity } = {}) {
  const identity = activeProcess?.processIdentity;
  if (
    (identity === undefined || hasUnverifiedProcessIdentity(identity)) &&
    isProcessGroupAlive(activeProcess?.processGroupId)
  ) {
    if (identity === undefined) warnLegacyIdentity();
    return true;
  }
  return isProcessAlive(activeProcess?.pid, identity, { probe });
}

export async function readActiveProcess(dir) {
  try {
    return JSON.parse(await readFile(join(dir, 'active-command.json'), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

function parseLockOwner(name) {
  const match = /^owner-(\d+)-([0-9a-f-]+)$/.exec(name);
  if (!match) return null;
  return { pid: Number(match[1]), token: match[2] };
}

function unreadableLockError(path) {
  return new Error(`Run already active; lock directory "${path}" is unreadable or stale.`);
}

export async function readLockOwner(lockPath) {
  let entries;
  try {
    entries = await readdir(lockPath);
  } catch (error) {
    if (error.code === 'ENOENT') throw error;
    throw unreadableLockError(lockPath);
  }

  const owners = entries.filter((entry) => parseLockOwner(entry));
  const temporaryEntries = entries.filter((entry) => entry.endsWith('.tmp'));
  if (entries.length === 0) return null;
  if (owners.length !== 1 || owners.length + temporaryEntries.length !== entries.length) {
    throw unreadableLockError(lockPath);
  }

  const owner = parseLockOwner(owners[0]);
  try {
    const data = JSON.parse(await readFile(join(lockPath, owners[0]), 'utf8'));
    return { ...data, ...owner, path: join(lockPath, owners[0]) };
  } catch (error) {
    if (error.code === 'ENOENT') throw error;
    throw unreadableLockError(lockPath);
  }
}

/** @param {string} runDir @param {{ignoreOwnerToken?: string}} [options] */
export async function readLock(runDir, { ignoreOwnerToken = undefined } = {}) {
  const lockDir = join(runDir, 'lock');
  const activeProcess = await readActiveProcess(runDir);
  let owner;
  try {
    owner = await readLockOwner(lockDir);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { present: false, active: isActiveProcessAlive(activeProcess), owner: null, activeProcess };
  }
  return {
    present: true,
    active:
      (owner?.token !== ignoreOwnerToken && isProcessAlive(owner?.pid, owner?.processIdentity)) ||
      isActiveProcessAlive(activeProcess),
    owner,
    activeProcess,
  };
}
