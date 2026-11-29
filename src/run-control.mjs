import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { signalProcessGroup } from './command.mjs';
import { assertConfiguredRuntime, hermeticRuntimes, removeHermeticContainer } from './hermetic.mjs';
import { operationalContext } from './operational-context.mjs';
import { isActiveProcessAlive, isProcessAlive, readActiveProcess } from './run-lock.mjs';
import { readRun } from './run-read.mjs';
import { RunState, slugFor } from './state.mjs';

export async function cancelRun(name, options = {}) {
  const { cwd = process.cwd(), configPath } = /** @type {any} */ (options);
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
  if (!isActiveProcessAlive(activeProcess) && run.lock.owner?.pid && run.lock.owner.pid !== process.pid) {
    activeProcess = (await discoverActiveProcess(run.summary.runDir, run.lock.owner.pid)) ?? activeProcess;
  }
  let runtimes;
  const validateContainerRuntime = async (container) => {
    if (!container) return;
    runtimes ??= hermeticRuntimes((await operationalContext(cwd, configPath, { validate: true })).config);
    assertConfiguredRuntime(container, runtimes);
  };
  await validateContainerRuntime(activeProcess?.container);
  if (activeProcess && !activeProcess.container && !(await stopProcesses([activeProcess]))) {
    throw new Error(`Cancellation timed out for run "${name}"; its lock was retained.`);
  }
  const runnerTargets = [];
  if (run.lock.owner?.pid && run.lock.owner.pid !== process.pid && run.lock.active) {
    killedPid = run.lock.owner.pid;
    runnerTargets.push({ pid: run.lock.owner.pid });
  }
  if (runnerTargets.length && !(await stopProcesses(runnerTargets))) {
    throw new Error(`Cancellation timed out for run "${name}"; its lock was retained.`);
  }
  if (
    !(await stopActiveProcessesAfterRunner(run.summary.runDir, runnerTargets[0]?.pid ?? null, validateContainerRuntime))
  ) {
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

  if (run.lock.owner) {
    await RunState.releaseLock(run.summary.runDir, run.lock.owner);
  } else if (run.lock.present) {
    await rm(join(run.summary.runDir, 'lock'), { recursive: true, force: true });
  }

  const refreshed = await readRun(context.runsDir, slug);
  return { ...refreshed.summary, killedPid, status: 'cancelled' };
}

function signalProcess(pid, signal) {
  if (!isProcessAlive(pid) || pid === process.pid) return false;
  try {
    process.kill(pid, signal);
    return true;
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
    return false;
  }
}

async function waitForProcessesToStop(targets, timeoutMs) {
  const watched = targets.filter(
    ({ pid, processGroupId }) =>
      (Number.isInteger(processGroupId) && processGroupId > 0 && processGroupId !== process.pid) ||
      (Number.isInteger(pid) && pid > 0 && pid !== process.pid),
  );
  const deadline = Date.now() + timeoutMs;
  while (watched.some(isActiveProcessAlive) && Date.now() < deadline) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  return !watched.some(isActiveProcessAlive);
}

async function discoverActiveProcess(runDir, runnerPid) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const activeProcess = await readActiveProcess(runDir);
    if (activeProcess?.container || (activeProcess && isActiveProcessAlive(activeProcess))) return activeProcess;
    if (!isProcessAlive(runnerPid)) return null;
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
  return null;
}

async function stopActiveProcessesAfterRunner(runDir, runnerPid, validateContainerRuntime) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const activeProcess = await readActiveProcess(runDir);
    await validateContainerRuntime(activeProcess?.container);
    if (activeProcess && isActiveProcessAlive(activeProcess) && !(await stopProcesses([activeProcess]))) {
      return false;
    }

    const remainingProcess = await readActiveProcess(runDir);
    const runnerAlive = runnerPid !== null && isProcessAlive(runnerPid);
    if (!runnerAlive && (!remainingProcess || !isActiveProcessAlive(remainingProcess))) return true;
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
  return false;
}

function signalTarget(target, signal) {
  if (process.platform === 'win32') return signalProcessGroup(target.pid, signal);
  if (target.processGroupId && signalProcessGroup(target.processGroupId, signal)) return true;
  return signalProcess(target.pid, signal);
}

async function stopProcesses(targets) {
  const watched = targets.filter(
    ({ pid, processGroupId }) =>
      (Number.isInteger(processGroupId) && processGroupId > 0 && processGroupId !== process.pid) ||
      (Number.isInteger(pid) && pid > 0 && pid !== process.pid),
  );
  if (!watched.length) return true;
  for (const target of watched) signalTarget(target, 'SIGTERM');
  if (await waitForProcessesToStop(watched, 1000)) return true;
  for (const target of watched) signalTarget(target, 'SIGKILL');
  return waitForProcessesToStop(watched, 5000);
}
