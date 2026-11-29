import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function isProcessGroupAlive(groupId) {
  if (process.platform === 'win32' || !Number.isInteger(groupId) || groupId <= 0 || groupId === process.pid)
    return false;
  try {
    process.kill(-groupId, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

export function isActiveProcessAlive(activeProcess) {
  return isProcessGroupAlive(activeProcess?.processGroupId) || isProcessAlive(activeProcess?.pid);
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

export async function readLock(runDir) {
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
    active: isProcessAlive(owner?.pid) || isActiveProcessAlive(activeProcess),
    owner,
    activeProcess,
  };
}
