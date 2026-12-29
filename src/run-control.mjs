import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { signalProcessGroup } from './command.mjs';
import { recordRunResolution } from './decision-hook.mjs';
import { assertConfiguredRuntime, hermeticRuntimes, removeHermeticContainer } from './hermetic.mjs';
import { operationalContext } from './operational-context.mjs';
import {
  hasUnverifiedProcessIdentity,
  isActiveProcessAlive,
  isProcessAlive,
  isProcessGroupAlive,
  pidExists,
  readActiveProcess,
} from './run-lock.mjs';
import { readRun } from './run-read.mjs';
import { RunState, slugFor } from './state.mjs';

export async function cancelRun(name, options = {}) {
  const { cwd = process.cwd(), configPath, signal = signalTarget } = /** @type {any} */ (options);
  const context = await operationalContext(cwd, configPath);
  const slug = slugFor(name);
  if (!slug) throw new Error('A run name is required.');
  const run = await readRun(context.runsDir, slug);
  if (!run) throw new Error(`Run "${name}" was not found in ${context.runsDir}.`);
  if (
    (!run.lock.active && !run.lock.activeProcess?.container && run.summary.status !== 'interrupted') ||
    run.state.status === 'completed'
  ) {
    throw new Error(`Run "${name}" is not active and cannot be cancelled.`);
  }

  const cancelledAt = new Date().toISOString();
  let killedPid = null;
  let activeProcess = run.lock.activeProcess;
  const owner = run.lock.owner;
  const runner = owner?.pid !== process.pid && isProcessAlive(owner?.pid, owner?.processIdentity) ? owner : null;
  if (!isActiveProcessAlive(activeProcess) && runner) {
    activeProcess = (await discoverActiveProcess(run.summary.runDir, runner)) ?? activeProcess;
  }
  let runtimes;
  const validateContainerRuntime = async (container) => {
    if (!container) return;
    runtimes ??= hermeticRuntimes((await operationalContext(cwd, configPath, { validate: true })).config);
    assertConfiguredRuntime(container, runtimes);
  };
  await validateContainerRuntime(activeProcess?.container);
  if (activeProcess && !activeProcess.container && !(await stopProcesses([activeProcess], signal))) {
    throw new Error(`Cancellation timed out for run "${name}"; its lock was retained.`);
  }
  if (runner && isActiveProcessAlive(runner)) {
    killedPid = runner.pid;
    if (!(await stopProcesses([runner], signal))) {
      throw new Error(`Cancellation timed out for run "${name}"; its lock was retained.`);
    }
  }
  if (!(await stopActiveProcessesAfterRunner(run.summary.runDir, runner, validateContainerRuntime, signal))) {
    throw new Error(`Cancellation timed out for run "${name}"; its lock was retained.`);
  }

  const activeProcessPath = join(run.summary.runDir, 'active-command.json');
  const remainingProcess = await readActiveProcess(run.summary.runDir);
  const container = remainingProcess?.container ?? activeProcess?.container;
  if (container) {
    await validateContainerRuntime(container);
    await removeHermeticContainer(container, { activeProcessPath });
  }

  // No runner can write state after this point, so this record cannot be
  // overwritten by a final command/phase save from the cancelled run.
  const state = await RunState.open(context.runsDir, slug, {}, { resume: true, lock: false });
  await state.record({ status: 'cancelled', cancelledAt, cancelReason: 'cancelled by operator' });
  const resolution = await recordRunResolution(
    { config: context.config, state, repoRoot: state.data.repoRoot ?? context.repoRoot },
    { outcome: 'abandoned', reason: 'run cancelled by operator' },
  );
  if (resolution?.error) console.warn(`decision hook: ${resolution.error}`);

  if (run.lock.owner) {
    await RunState.releaseLock(run.summary.runDir, run.lock.owner);
  } else if (run.lock.present) {
    await rm(join(run.summary.runDir, 'lock'), { recursive: true, force: true });
  }

  const refreshed = await readRun(context.runsDir, slug);
  return { ...refreshed.summary, killedPid, status: 'cancelled' };
}

function signalProcess(target, signal) {
  const { pid, processIdentity } = target;
  if (pid === process.pid || hasUnverifiedProcessIdentity(processIdentity) || !isProcessAlive(pid, processIdentity)) {
    return false;
  }
  try {
    process.kill(pid, signal);
    return true;
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
    return false;
  }
}

function targetExists(target, exists) {
  if (exists) return exists(target);
  const identity = target?.processIdentity;
  if (
    (identity === undefined || hasUnverifiedProcessIdentity(identity)) &&
    isProcessGroupAlive(target?.processGroupId)
  ) {
    return true;
  }
  return Number.isInteger(target?.pid) && target.pid > 0 && pidExists(target.pid);
}

/**
 * Wait for watched targets to stop. Probes identity once per target up front,
 * polls with cheap PID/process-group existence checks, and re-probes identity
 * before reporting any target still alive so a reused PID does not count.
 */
export async function waitForProcessesToStop(
  targets,
  timeoutMs,
  { probe = undefined, exists = undefined, pollMs = 50 } = {},
) {
  const isAlive = probe
    ? (target) => isActiveProcessAlive(target, { probe })
    : (target) => isActiveProcessAlive(target);
  const watched = targets.filter(
    ({ pid, processGroupId }) =>
      (Number.isInteger(processGroupId) && processGroupId > 0 && processGroupId !== process.pid) ||
      (Number.isInteger(pid) && pid > 0 && pid !== process.pid),
  );
  let remaining = watched.filter(isAlive);
  if (!remaining.length) return true;
  const deadline = Date.now() + timeoutMs;
  let waited = false;
  while (Date.now() < deadline) {
    waited = true;
    const delayMs = Math.min(pollMs, Math.max(0, deadline - Date.now()));
    await new Promise((resolveWait) => setTimeout(resolveWait, delayMs));
    remaining = remaining.filter((target) => targetExists(target, exists));
    if (!remaining.length) return true;
  }
  return waited ? !remaining.some(isAlive) : false;
}

async function discoverActiveProcess(runDir, runner) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const activeProcess = await readActiveProcess(runDir);
    if (activeProcess?.container || (activeProcess && isActiveProcessAlive(activeProcess))) return activeProcess;
    if (!isActiveProcessAlive(runner)) return null;
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
  return null;
}

async function stopActiveProcessesAfterRunner(runDir, runner, validateContainerRuntime, signal) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const activeProcess = await readActiveProcess(runDir);
    await validateContainerRuntime(activeProcess?.container);
    if (activeProcess && isActiveProcessAlive(activeProcess) && !(await stopProcesses([activeProcess], signal))) {
      return false;
    }

    const remainingProcess = await readActiveProcess(runDir);
    const runnerAlive = isActiveProcessAlive(runner);
    if (!runnerAlive && (!remainingProcess || !isActiveProcessAlive(remainingProcess))) return true;
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
  return false;
}

export function signalTarget(target, signal) {
  const { pid, processGroupId, processIdentity } = target;
  if (pid === process.pid || hasUnverifiedProcessIdentity(processIdentity)) return false;
  if (process.platform === 'win32') {
    if (processIdentity !== undefined && !isProcessAlive(pid, processIdentity)) return false;
    return signalProcessGroup(pid, signal, { onFailure: () => signalProcess(target, signal) });
  }
  if (processGroupId && (processIdentity === undefined || processGroupId === pid)) {
    if (processIdentity !== undefined && !isProcessAlive(pid, processIdentity)) return false;
    if (signalProcessGroup(processGroupId, signal)) return true;
  }
  return signalProcess(target, signal);
}

async function stopProcesses(targets, signal) {
  const watched = targets.filter(
    ({ pid, processGroupId }) =>
      (Number.isInteger(processGroupId) && processGroupId > 0 && processGroupId !== process.pid) ||
      (Number.isInteger(pid) && pid > 0 && pid !== process.pid),
  );
  if (!watched.length) return true;
  for (const target of watched) {
    if (!isActiveProcessAlive(target)) continue;
    if (hasUnverifiedProcessIdentity(target.processIdentity)) {
      throw new Error(
        `Cannot cancel process ${target.pid} without a verified process identity; the run lock was retained.`,
      );
    }
    signal(target, 'SIGTERM');
  }
  if (await waitForProcessesToStop(watched, 1000)) return true;
  for (const target of watched) {
    if (isActiveProcessAlive(target)) signal(target, 'SIGKILL');
  }
  return waitForProcessesToStop(watched, 5000);
}
