/** @typedef {import('./types.js').RunData} RunData */
/** @typedef {import('./types.js').ManifestEntry} ManifestEntry */

import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { existsSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { assertConfiguredRuntime, removeHermeticContainer } from './hermetic.mjs';
import { isActiveProcessAlive, isProcessAlive, readActiveProcess, readLockOwner } from './run-lock.mjs';
import { MANIFEST_VERSION, Manifest } from './manifest.mjs';
import { processIdentity } from './process-identity.mjs';

export const STATE_SCHEMA_VERSION = 1;

export class RunLockedError extends Error {}

function newRunId() {
  return `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
}

async function pathExists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function lockOwnerName(lockToken) {
  return `owner-${lockToken.pid}-${lockToken.token}`;
}

function lockOwnerPath(lockPath, lockToken) {
  return join(lockPath, lockOwnerName(lockToken));
}

function validateSchema(data, source) {
  const version = Object.hasOwn(data, 'schemaVersion') ? data.schemaVersion : 0;
  if (!Number.isInteger(version)) {
    throw new Error(`Unsupported ${source} schemaVersion ${version}; expected an integer version.`);
  }
  if (version > STATE_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported ${source} schemaVersion ${version}; this aloop version supports ${STATE_SCHEMA_VERSION}.`,
    );
  }
  if (version < STATE_SCHEMA_VERSION && version !== 0) {
    throw new Error(
      `Unsupported ${source} schemaVersion ${version}; no migration is available to ${STATE_SCHEMA_VERSION}.`,
    );
  }
  return version === 0 ? { ...data, schemaVersion: STATE_SCHEMA_VERSION } : data;
}

/** @type {string | undefined} */
let ownProcessIdentity;
let warnedUnverifiedOwnIdentity = false;

const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_RETRY_DELAYS_MS = [10, 20, 40, 80, 160, 320, 640];

// Windows refuses to rename over a file another process has open (EPERM,
// sometimes EACCES or EBUSY), which happens when `aloop watch`, `status` or an
// editor reads state.json while the runner saves it. Those readers hold the
// file briefly, so retry with backoff (about 1.3 s in total) before failing.
// POSIX renames replace an open file atomically, so this never retries there.
/** @param {string} from @param {string} to */
export async function renameReplacing(from, to, { platform = process.platform, delays = RENAME_RETRY_DELAYS_MS } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      if (platform !== 'win32' || !RENAME_RETRY_CODES.has(error.code) || attempt >= delays.length) throw error;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, delays[attempt]));
    }
  }
}

async function atomicWrite(path, contents) {
  const tempPath = `${path}.tmp`;
  await writeFile(tempPath, contents, 'utf8');
  await renameReplacing(tempPath, path);
}

async function publishLock(lockPath, lockToken, contents) {
  const temporaryPath = `${lockPath}.tmp-${lockToken.token}`;
  try {
    await mkdir(temporaryPath);
    await writeFile(lockOwnerPath(temporaryPath, lockToken), contents, { encoding: 'utf8', flag: 'wx' });
    await rename(temporaryPath, lockPath);
  } catch (error) {
    await rm(temporaryPath, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Run state, persisted after every phase.
 *
 * The point is resumability: a run that dies in the docs phase should restart
 * at the docs phase, not re-implement the work item. State lives next to the
 * run's logs rather than in a session, so `--resume` works even if the run is
 * resumed with a different engine than started it.
 */
export function slugFor(input) {
  if (!input) return '';
  return input
    .split(/[\\/]/)
    .at(-1)
    .replace(/\.(md|txt|markdown)$/i, '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase();
}

export class RunState {
  /** @param {string} dir @param {RunData} data @param {boolean} [readOnly] */
  constructor(dir, data, readOnly = false, manifest = new Manifest(), lockToken = null, manifestMetadata = {}) {
    this.dir = dir;
    this.data = data;
    this.readOnly = readOnly;
    this.manifest = manifest;
    this.manifestMetadata = manifestMetadata;
    this.lockToken = lockToken;
    this.exitHandler = null;
  }

  static async open(
    runsDir,
    slug,
    seed,
    {
      readOnly = false,
      create = !readOnly,
      resume = false,
      lock = !readOnly,
      runtimes = new Set(['docker', 'podman']),
    } = {},
  ) {
    const dir = join(runsDir, slug);
    const freshData = {
      runId: seed.runId ?? newRunId(),
      startedAt: new Date().toISOString(),
      completed: [],
      rounds: {},
      reviewedShas: {},
      phaseBaselines: {},
      ...seed,
      schemaVersion: STATE_SCHEMA_VERSION,
    };
    let lockToken = null;
    try {
      if (create) await mkdir(dir, { recursive: true });
      if (lock && create) lockToken = await RunState.acquireLock(dir, freshData.runId, runtimes);

      let data = freshData;
      if (create) {
        const path = join(dir, 'state.json');
        let hasExistingRun = false;
        try {
          const persisted = validateSchema(JSON.parse(await readFile(path, 'utf8')), 'state');
          data = {
            ...persisted,
            runId: persisted.runId ?? freshData.runId,
            schemaVersion: STATE_SCHEMA_VERSION,
          };
          hasExistingRun = true;
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }

        const manifestPath = join(dir, 'manifest.json');
        try {
          validateSchema(JSON.parse(await readFile(manifestPath, 'utf8')), 'manifest');
          hasExistingRun = true;
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        if (hasExistingRun && !resume) {
          throw new Error(
            `Run directory "${dir}" already contains a run; use --resume to continue it or choose a new --name.`,
          );
        }
      }
      let manifest = new Manifest();
      let manifestMetadata = {};
      if (create) {
        try {
          const saved = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
          manifest = new Manifest(/** @type {ManifestEntry[]} */ (saved.phases ?? []));
          manifestMetadata = saved;
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
      const state = new RunState(dir, data, readOnly, manifest, lockToken, manifestMetadata);
      if (lockToken) state.installExitHandler();
      return state;
    } catch (error) {
      if (lockToken) await RunState.releaseLock(dir, lockToken);
      throw error;
    }
  }

  static async acquireLock(
    dir,
    runId,
    runtimes = new Set(['docker', 'podman']),
    { recover = true, readProcessIdentity = processIdentity, warn = console.warn } = {},
  ) {
    const path = join(dir, 'lock');
    // This process's identity never changes, so probe it once. On Windows each
    // probe is a PowerShell launch that can take seconds on a busy machine.
    let identity;
    if (readProcessIdentity === processIdentity) {
      ownProcessIdentity ??= processIdentity(process.pid) ?? undefined;
      identity = ownProcessIdentity ?? null;
    } else {
      identity = readProcessIdentity(process.pid) ?? null;
    }
    if (identity === null && !warnedUnverifiedOwnIdentity) {
      warnedUnverifiedOwnIdentity = true;
      warn(
        'Warning: Could not verify this process identity. Acquiring an unverified run lock; cancel will refuse to signal this process.',
      );
    }
    const lockToken = {
      pid: process.pid,
      processIdentity: identity,
      startedAt: new Date().toISOString(),
      runId,
      token: randomUUID(),
    };
    const contents = `${JSON.stringify(lockToken, null, 2)}\n`;
    let retryPermissionError = process.platform === 'win32';
    while (true) {
      try {
        await publishLock(path, lockToken, contents);
        break;
      } catch (error) {
        // POSIX rejects a rename onto the existing (non-empty) lock directory
        // with EEXIST/ENOTEMPTY — the signal that the lock is already held.
        // Windows rejects the same rename with EPERM (sometimes EACCES)
        // instead, so without this a `--resume` that finds any prior lock dir
        // crashes with "EPERM: operation not permitted, rename". Treat those as
        // contention too, but only when the lock path is actually present, so a
        // genuine permission failure still surfaces instead of spinning here.
        const permissionError = ['EPERM', 'EACCES'].includes(error.code);
        const contended = ['EEXIST', 'ENOTEMPTY'].includes(error.code) || (permissionError && (await pathExists(path)));
        if (!contended) {
          // A contender may have removed the empty directory since rename
          // failed. Retry once so a genuine permission failure still surfaces.
          if (!permissionError || !retryPermissionError) throw error;
          retryPermissionError = false;
          continue;
        }
      }

      let existing;
      try {
        existing = await readLockOwner(path);
      } catch (readError) {
        if (readError.code === 'ENOENT') continue;
        throw readError;
      }
      if (!existing) {
        // A contender may have published a new owner after our read. Removing
        // only an empty directory keeps that new lock intact.
        try {
          await rmdir(path);
        } catch (error) {
          if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) {
            if (!['EPERM', 'EACCES'].includes(error.code) || !retryPermissionError) throw error;
            retryPermissionError = false;
          }
        }
        continue;
      }
      if (isProcessAlive(existing.pid, existing.processIdentity, { probeFailureMeansAlive: true })) {
        throw new RunLockedError(
          `Run already active for "${dir}" (pid ${existing.pid}); wait for it to finish or remove a stale lock after confirming the process is gone.`,
        );
      }

      const activeProcess = await readActiveProcess(dir);
      if (!activeProcess?.container && isActiveProcessAlive(activeProcess)) {
        throw new RunLockedError(
          `Run still has an active command for "${dir}" (pid ${activeProcess.pid}); wait for it to finish before resuming.`,
        );
      }

      // On Windows two contenders can both rename an open stale owner.
      // Remove only the stale owner by name and compete to publish a new
      // non-empty lock directory through the normal acquisition path.
      await rm(`${existing.path}.tmp`, { force: true });
      await rm(existing.path, { force: true });
    }
    try {
      if (recover) await RunState.recoverCommand(dir, runtimes);
      return lockToken;
    } catch (error) {
      if (!(await readActiveProcess(dir))?.container) await RunState.releaseLock(dir, lockToken);
      throw error;
    }
  }

  static async recoverCommand(dir, runtimes) {
    const activeProcess = await readActiveProcess(dir);
    if (activeProcess?.container) {
      assertConfiguredRuntime(activeProcess.container, runtimes);
      await removeHermeticContainer(activeProcess.container);
    }
    if (isActiveProcessAlive(activeProcess)) {
      throw new Error(
        `Run still has an active command for "${dir}" (pid ${activeProcess.pid}); wait for it to finish before resuming.`,
      );
    }
    if (activeProcess) await rm(join(dir, 'active-command.json'), { force: true });
  }

  static async releaseLock(dir, lockToken) {
    const path = join(dir, 'lock');
    const ownerPath = lockOwnerPath(path, lockToken);
    const releasedPath = `${path}.released-${lockToken.token}`;
    try {
      const current = await readLockOwner(path);
      if (!current || current.path !== ownerPath) return;
      await rename(path, releasedPath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return;
    }
    await rm(releasedPath, { recursive: true, force: true });
  }

  installExitHandler() {
    this.exitHandler = () => {
      try {
        if (existsSync(join(this.dir, 'active-command.json'))) return;
        if (!readdirSync(this.lockPath).includes(lockOwnerName(this.lockToken))) return;
        const releasedPath = `${this.lockPath}.released-${this.lockToken.token}`;
        renameSync(this.lockPath, releasedPath);
        rmSync(releasedPath, { recursive: true, force: true });
      } catch (error) {
        if (error.code !== 'ENOENT') {
          // The process is exiting; there is no useful recovery path here.
        }
      }
    };
    process.once('exit', this.exitHandler);
  }

  get path() {
    return join(this.dir, 'state.json');
  }

  get lockPath() {
    return join(this.dir, 'lock');
  }

  get manifestPath() {
    return join(this.dir, 'manifest.json');
  }

  get snapshotPath() {
    return join(this.dir, 'snapshot.json');
  }

  async hasSnapshot() {
    try {
      await access(this.snapshotPath);
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  }

  async saveSnapshot(snapshot) {
    if (this.readOnly || (await this.hasSnapshot())) return;
    await atomicWrite(this.snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`);
  }

  logPath(name) {
    return join(this.dir, `${name}.log`);
  }

  verdictPath(round) {
    return join(this.dir, `verdict-round-${round}.json`);
  }

  isComplete(name) {
    return this.data.completed.includes(name);
  }

  /** Record the phase or sub-phase that is starting now. */
  async enterPhase(name) {
    if (this.readOnly) return;
    await this.record({ currentPhase: name, phaseStartedAt: new Date().toISOString() });
  }

  async markComplete(name, details = {}) {
    if (!this.data.completed.includes(name)) this.data.completed.push(name);
    this.data.phases = { ...this.data.phases, [name]: { finishedAt: new Date().toISOString(), ...details } };
    await this.save();
  }

  async baselineFor(name, compute) {
    const phaseBaselines = this.data.phaseBaselines ?? {};
    if (phaseBaselines[name]) return phaseBaselines[name];
    const baseline = await compute();
    await this.record({ phaseBaselines: { ...phaseBaselines, [name]: baseline } });
    return baseline;
  }

  async clearBaseline(name) {
    if (!this.data.phaseBaselines?.[name]) return;
    const { [name]: _cleared, ...phaseBaselines } = this.data.phaseBaselines;
    await this.record({ phaseBaselines });
  }

  /**
   * Add `outcome` (how the run ended, from `aloop reconcile`) to a run nobody is
   * working on. `beforeWrite` runs under the run lock; if it throws, nothing is
   * written. Only state.json is rewritten, and `updatedAt` stays: the run
   * itself did not change. Returns the saved data, or null when the run is locked
   * or no longer matches `expected`.
   */
  static async recordOutcome(dir, outcome, expected, { beforeWrite = async (_data) => {} } = {}) {
    let lockToken;
    try {
      lockToken = await RunState.acquireLock(dir, 'reconcile', undefined, { recover: false });
    } catch (error) {
      if (error instanceof RunLockedError) return null;
      throw error;
    }
    try {
      const path = join(dir, 'state.json');
      const data = validateSchema(JSON.parse(await readFile(path, 'utf8')), 'state');
      if (data.status !== expected.status || data.updatedAt !== expected.updatedAt) return null;
      // Another reconcile writes without moving `updatedAt`.
      if (data.outcome?.reconciledAt !== expected.outcome?.reconciledAt) return null;
      await beforeWrite(data);
      if (outcome) data.outcome = outcome;
      else delete data.outcome;
      await atomicWrite(path, `${JSON.stringify(data, null, 2)}\n`);
      return data;
    } finally {
      await RunState.releaseLock(dir, lockToken);
    }
  }

  async record(patch) {
    Object.assign(this.data, patch);
    await this.save();
  }

  async saveManifest(manifest) {
    if (this.readOnly) return;
    this.manifestMetadata = { ...this.manifestMetadata, ...manifest };
    await this.persistManifest();
  }

  async persistManifest() {
    const data = {
      ...this.manifestMetadata,
      manifestVersion: MANIFEST_VERSION,
      schemaVersion: STATE_SCHEMA_VERSION,
      phases: this.manifest.entries,
    };
    await atomicWrite(this.manifestPath, `${JSON.stringify(data, null, 2)}\n`);
  }

  /**
   * Persist, unless this is a dry run.
   *
   * A dry run that recorded phases as complete would poison the next
   * `--resume`, which would then skip work that never actually happened.
   */
  async save() {
    if (this.readOnly) return;
    this.data.schemaVersion = STATE_SCHEMA_VERSION;
    if (!this.data.runId) this.data.runId = newRunId();
    this.data.updatedAt = new Date().toISOString();
    await atomicWrite(this.path, `${JSON.stringify(this.data, null, 2)}\n`);
    await this.persistManifest();
  }

  async release() {
    if (!this.lockToken) return;
    if (this.exitHandler) process.removeListener('exit', this.exitHandler);
    const lockToken = this.lockToken;
    this.lockToken = null;
    if (!(await readActiveProcess(this.dir))?.container) await RunState.releaseLock(this.dir, lockToken);
  }
}
