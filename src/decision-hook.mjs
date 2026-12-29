/**
 * Opt-in incident reporting for stalled, ambiguous, and failed runs.
 *
 * The hook writes one append-only JSONL event per failed attempt to a durable
 * spool. It only reads the decision inbox (`rules --json` and `learnings`) for
 * context; it never syncs a producer set. Downstream consumers join the spool
 * with other incident producers without treating one event as a full snapshot.
 */

import { createHash } from 'node:crypto';
import { mkdir, open, readFile, stat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { runCommand } from './command.mjs';
import { boundedText, formatEngineFailure, redactSecrets, stderrTail } from './failure.mjs';

export const DECISION_SCHEMA_VERSION = 1;
export const DEFAULT_DECISION_TIMEOUT_MS = 5000;
export const DEFAULT_LEARNINGS_LIMIT = 2000;
export const LOG_TAIL_BYTES = 8192;

const HOOK_KEYS = ['enabled', 'spool', 'bin', 'timeoutMs', 'repo'];

/** @returns {string} */
export function defaultDecisionSpool() {
  return process.env.ALOOP_DECISION_SPOOL?.trim() || join(homedir(), '.local', 'state', 'aloop', 'incidents.jsonl');
}

function expandHome(path) {
  return path.replace(/^~(?=$|[\\/])/, () => homedir());
}

function hookError(error) {
  return boundedText(error?.message ?? String(error), 240);
}

/**
 * Normalize an opt-in decision hook config block.
 *
 * @param {unknown} value
 * @param {{ repoRoot?: string }} [options]
 * @returns {import('./types.js').DecisionHookConfig | null}
 */
export function normalizeDecisionHookConfig(value, { repoRoot = process.cwd() } = {}) {
  if (value === undefined || value === null || value === false) return null;
  if (value === true) value = {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('`decisionHook` must be null, false, true, or an object.');
  }
  const configured = /** @type {Record<string, any>} */ (value);
  for (const key of Object.keys(configured)) {
    if (!HOOK_KEYS.includes(key)) {
      throw new Error(`decisionHook has unknown key "${key}"; expected ${HOOK_KEYS.join(', ')}.`);
    }
  }
  if (configured.enabled !== undefined && typeof configured.enabled !== 'boolean') {
    throw new Error('`decisionHook.enabled` must be a boolean.');
  }
  if (configured.enabled === false) return null;
  if (configured.spool !== undefined && (typeof configured.spool !== 'string' || !configured.spool.trim())) {
    throw new Error('`decisionHook.spool` must be a non-empty file path.');
  }
  if (configured.bin !== undefined && (typeof configured.bin !== 'string' || !configured.bin.trim())) {
    throw new Error('`decisionHook.bin` must be a non-empty command name or path.');
  }
  if (
    configured.timeoutMs !== undefined &&
    (!Number.isInteger(configured.timeoutMs) || configured.timeoutMs <= 0 || configured.timeoutMs > 2_147_483_647)
  ) {
    throw new Error('`decisionHook.timeoutMs` must be a positive integer.');
  }
  if (configured.repo !== undefined && (typeof configured.repo !== 'string' || !configured.repo.trim())) {
    throw new Error('`decisionHook.repo` must be a non-empty repository name.');
  }
  const configuredSpool = configured.spool?.trim() || defaultDecisionSpool();
  const expanded = expandHome(configuredSpool);
  const spool = isAbsolute(expanded) ? resolve(expanded) : resolve(repoRoot, expanded);
  const bin = configured.bin?.trim() || 'operator-decisions';
  const timeoutMs = configured.timeoutMs ?? DEFAULT_DECISION_TIMEOUT_MS;
  const repo = configured.repo?.trim() || null;
  return { enabled: true, spool, bin, timeoutMs, ...(repo ? { repo } : {}) };
}

function hookFor(runtime) {
  const repoRoot =
    runtime.repoRoot ??
    runtime.state?.data?.repoRoot ??
    runtime.state?.manifestMetadata?.repoRoot ??
    runtime.cwd ??
    process.cwd();
  return normalizeDecisionHookConfig(runtime.config?.decisionHook, { repoRoot });
}

function repoName(runtime, hook) {
  if (hook.repo) return hook.repo;
  const root =
    runtime.state?.data?.repoRoot ??
    runtime.state?.manifestMetadata?.repoRoot ??
    runtime.state?.data?.worktree ??
    runtime.cwd ??
    process.cwd();
  return basename(resolve(root)) || 'repo';
}

export function incidentKey({ repo, run, phase, attempt }) {
  const key = `aloop:${repo}:${run}:${phase}:${attempt}`;
  if (key.length <= 300) return key;
  return `${key.slice(0, 260)}:${hashText(key).slice(0, 12)}`;
}

export function incidentClass(kind) {
  return `failure.aloop.${kind}`;
}

function hashText(text) {
  return createHash('sha256').update(text).digest('hex');
}

const BLOCKED_PREFIX = String.raw`(?:[-*]\s+|\d+\.\s+)?(?:\d{4}-\d{2}-\d{2}\s*[:—–-]\s*)?`;

export function parseBlockedLines(text) {
  const lines = [];
  const pattern = new RegExp(String.raw`^\s*${BLOCKED_PREFIX}BLOCKED:\s*([a-z][a-z-]*)\s*:\s*(.+?)\s*$`, 'i');
  const prefix = new RegExp(`^${BLOCKED_PREFIX}`, 'i');
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const match = pattern.exec(raw);
    if (match) lines.push({ category: match[1].toLowerCase(), line: raw.trim().replace(prefix, '') });
  }
  return lines;
}

function classifyKind({ requestedKind, reason, error, blocked }) {
  const category = blocked.at(-1)?.category;
  if (category === 'task' || category === 'rules') return 'ambiguity';
  if (category === 'environment' || category === 'gate-check') return 'failure';
  if (error) return 'failure';
  if (requestedKind) return requestedKind;
  return /\bpublish failed\b/i.test(String(reason ?? '')) ? 'failure' : 'stall';
}

function tailFor(evidence, kind, label, text, extra = {}) {
  const redacted = redactSecrets(String(text ?? '')).trim();
  if (!redacted) return;
  evidence.push({ kind, label, text: boundedText(redacted, 2000), ...extra });
}

async function readableTail(path, maxBytes = LOG_TAIL_BYTES) {
  let handle;
  try {
    handle = await open(path, 'r');
    const info = await handle.stat();
    if (!info.isFile() || info.size === 0) return null;
    const length = Math.min(info.size, maxBytes);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, info.size - length);
    return buffer.toString('utf8');
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function readTaskText(state, taskFile) {
  const candidates = [taskFile, state?.data?.taskFile, state?.dir ? join(state.dir, 'task.md') : null].filter(
    (path) => typeof path === 'string' && path && path !== '-',
  );
  for (const path of candidates) {
    try {
      return (await readFile(path, 'utf8')).slice(0, 262_144);
    } catch {
      // Fall through to the next candidate or the inline task.
    }
  }
  return typeof state?.data?.task === 'string' ? state.data.task : '';
}

async function consultRules(hook, cwd, incidentClazz) {
  try {
    const { stdout } = await runCommand(hook.bin, ['rules', '--json'], { cwd, timeoutMs: hook.timeoutMs });
    let parsed;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      return { ok: false, error: 'invalid JSON from rules --json' };
    }
    const rules = Array.isArray(parsed?.rules) ? parsed.rules : [];
    const matching = rules
      .filter((rule) => rule && typeof rule === 'object' && rule.class === incidentClazz)
      .slice(0, 10)
      .map((rule) => ({
        id: boundedText(rule.id ?? '', 80),
        class: boundedText(rule.class ?? '', 120),
        choice: boundedText(rule.choice ?? '', 80),
        mode: boundedText(rule.mode ?? '', 40),
        ...(rule.expires ? { expires: boundedText(rule.expires, 80) } : {}),
      }));
    return {
      ok: true,
      version: Number.isInteger(parsed?.version) ? parsed.version : null,
      count: rules.length,
      matching,
    };
  } catch (error) {
    return { ok: false, error: hookError(error) };
  }
}

async function consultLearnings(hook, cwd) {
  try {
    const { stdout } = await runCommand(hook.bin, ['learnings'], { cwd, timeoutMs: hook.timeoutMs });
    const markdown = boundedText(stdout, DEFAULT_LEARNINGS_LIMIT);
    return { ok: true, markdown, truncated: String(stdout).trim().length > DEFAULT_LEARNINGS_LIMIT };
  } catch (error) {
    return { ok: false, error: hookError(error) };
  }
}

async function readSpoolFile(path) {
  let buffer;
  try {
    buffer = await readFile(path);
  } catch (error) {
    if (error.code === 'ENOENT') return { records: [], needsNewline: false };
    throw error;
  }
  const records = [];
  for (const line of buffer.toString('utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line);
      if (record && typeof record === 'object' && !Array.isArray(record)) records.push(record);
    } catch {
      // A truncated tail from a crash must not hide the valid earlier events.
    }
  }
  return { records, needsNewline: buffer.length > 0 && buffer[buffer.length - 1] !== 0x0a };
}

async function readSpool(path) {
  return (await readSpoolFile(path)).records;
}

const SPOOL_LOCK_TIMEOUT_MS = 10_000;
const SPOOL_LOCK_STALE_MS = 30_000;
const spoolQueues = new Map();

function serializeSpool(path, task) {
  const previous = spoolQueues.get(path) ?? Promise.resolve();
  const current = previous.then(task, task);
  const guard = current.catch(() => {});
  spoolQueues.set(path, guard);
  guard.finally(() => {
    if (spoolQueues.get(path) === guard) spoolQueues.delete(path);
  });
  return current;
}

async function acquireSpoolLock(path) {
  const lockPath = `${path}.lock`;
  const deadline = Date.now() + SPOOL_LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const handle = await open(lockPath, 'wx', 0o600);
      return { handle, lockPath };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let stale = false;
      try {
        const info = await stat(lockPath);
        stale = Date.now() - info.mtimeMs > SPOOL_LOCK_STALE_MS;
      } catch (statError) {
        if (statError.code === 'ENOENT') continue;
      }
      if (stale) {
        await unlink(lockPath).catch(() => {});
        continue;
      }
      if (Date.now() >= deadline) throw new Error(`timed out waiting for decision spool lock ${lockPath}`);
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
    }
  }
}

async function appendSpool(path, event) {
  return serializeSpool(path, async () => {
    await mkdir(dirname(path), { recursive: true });
    const { handle: lockHandle, lockPath } = await acquireSpoolLock(path);
    try {
      const { records, needsNewline } = await readSpoolFile(path);
      if (records.some((record) => record.id === event.id)) return false;
      const payload = Buffer.from(`${needsNewline ? '\n' : ''}${JSON.stringify(event)}\n`, 'utf8');
      const handle = await open(path, 'a', 0o600);
      try {
        let offset = 0;
        while (offset < payload.length) {
          const { bytesWritten } = await handle.write(payload, offset, payload.length - offset, null);
          if (!bytesWritten) throw new Error('decision spool write made no progress');
          offset += bytesWritten;
        }
        await handle.sync();
      } finally {
        await handle.close();
      }
      return true;
    } finally {
      await lockHandle.close().catch(() => {});
      await unlink(lockPath).catch(() => {});
    }
  });
}

function defaultAttempt(state, phase) {
  const count = state?.manifest?.entries?.filter((entry) => entry.phase === phase).length ?? 0;
  return Math.max(1, count);
}

async function currentRevision(runtime, state, phase) {
  if (runtime.git?.revParse) {
    const sha = await runtime.git.revParse().catch(() => null);
    if (sha) return sha;
  }
  const entries = state?.manifest?.entries ?? [];
  const entry = [...entries].reverse().find((candidate) => candidate.phase === phase) ?? entries.at(-1);
  return entry?.outputSha ?? entry?.inputSha ?? null;
}

/**
 * Record one incident for a stalled, ambiguous, or failed run attempt.
 *
 * @param {any} runtime `{ config, state, git?, dryRun?, repoRoot? }`
 * @param {Record<string, any>} [details]
 */
export async function recordRunIncident(runtime, details = {}) {
  let hook;
  try {
    hook = hookFor(runtime);
  } catch (error) {
    return { recorded: false, error: hookError(error) };
  }
  if (!hook || runtime.dryRun) return { recorded: false, disabled: true };
  try {
    const state = runtime.state;
    const phase = details.phase ?? state?.data?.currentPhase ?? 'unknown';
    const attempt = details.attempt ?? defaultAttempt(state, phase);
    const revision = details.revision ?? (await currentRevision(runtime, state, phase)) ?? 'unknown';
    const taskText = await readTaskText(state, details.taskFile);
    const blocked = parseBlockedLines(taskText);
    if (details.output) blocked.push(...parseBlockedLines(details.output));
    const lastBlocked = blocked.at(-1) ?? null;
    const kind = classifyKind({
      requestedKind: details.kind,
      reason: details.reason,
      error: details.error,
      blocked,
    });
    const reason = boundedText(details.reason ?? details.error?.message ?? (lastBlocked?.line || 'run stalled'), 500);
    const repo = repoName(runtime, hook);
    const run = state?.data?.name ?? basename(state?.dir ?? 'run');
    const runId = state?.data?.runId ?? null;
    const runDir = state?.dir ?? null;
    const branch = state?.data?.branch ?? details.branch ?? null;

    const evidence = [];
    if (details.output) tailFor(evidence, 'output', 'stalled output', details.output, { path: runDir });
    if (details.error) tailFor(evidence, 'error', 'run error', details.error.message ?? String(details.error));
    if (details.findings?.length) {
      tailFor(evidence, 'findings', 'outstanding findings', JSON.stringify(details.findings));
    }
    const entry =
      state?.manifest?.entries?.findLast(
        (candidate) => candidate.phase === phase && candidate.status !== 'completed',
      ) ?? state?.manifest?.entries?.findLast((candidate) => candidate.phase === phase);
    if (entry) {
      const cause = formatEngineFailure(entry);
      if (cause) tailFor(evidence, 'engine', 'engine failure', cause);
      if (entry.failure?.reason) tailFor(evidence, 'failure', 'manifest failure', entry.failure.reason);
      if (entry.failure?.engine?.stderrTail) {
        tailFor(evidence, 'log', 'engine stderr tail', entry.failure.engine.stderrTail);
      }
    }
    if (runDir) {
      const logPath = join(runDir, `${phase}.log`);
      const tail = await readableTail(logPath);
      if (tail) {
        tailFor(evidence, 'log', `${phase}.log tail`, stderrTail(tail), { path: logPath });
      }
    }
    for (const line of blocked.slice(-5)) {
      tailFor(evidence, 'blocked', `BLOCKED (${line.category})`, line.line, {
        ...(typeof state?.data?.taskFile === 'string' ? { path: state.data.taskFile } : {}),
      });
    }
    if (!evidence.length && reason) tailFor(evidence, 'reason', 'stall reason', reason);

    const incidentClazz = incidentClass(kind);
    const cwd = state?.data?.repoRoot ?? runtime.repoRoot ?? process.cwd();
    const consulted = {
      rules: await consultRules(hook, cwd, incidentClazz),
      learnings: await consultLearnings(hook, cwd),
    };

    const key = incidentKey({ repo, run, phase, attempt });
    const action = { repo, run, phase, attempt, revision };
    const event = {
      schemaVersion: DECISION_SCHEMA_VERSION,
      type: 'incident',
      id: hashText(JSON.stringify({ type: 'incident', key, revision, kind, runId })),
      key,
      at: new Date().toISOString(),
      producer: 'aloop',
      repo,
      run,
      runId,
      runDir,
      branch,
      phase,
      attempt,
      revision,
      kind,
      class: incidentClazz,
      reason,
      ...(lastBlocked ? { blockedCategory: lastBlocked.category } : {}),
      evidence,
      consulted,
      choices: [
        {
          id: 'a',
          label: 'Resume this attempt',
          detail: `Resume ${repo}/${run} at ${phase} attempt ${attempt} (${String(revision).slice(0, 12)}).`,
          recommended: true,
          action: { type: 'resume-run', ...action },
        },
        {
          id: 'b',
          label: 'Abandon this attempt',
          detail: `Stop scheduling ${repo}/${run} attempt ${attempt} and keep its evidence and commits.`,
          recommended: false,
          action: { type: 'abandon-run', ...action },
        },
      ],
    };
    const appended = await appendSpool(hook.spool, event);
    return { recorded: appended, duplicate: !appended, event };
  } catch (error) {
    return { recorded: false, error: hookError(error) };
  }
}

/**
 * Close open incidents for a completed or abandoned run, preserving history.
 *
 * @param {any} runtime `{ config, state, git?, dryRun?, repoRoot? }`
 * @param {{ outcome?: 'resolved' | 'abandoned', reason?: string }} [details]
 */
export async function recordRunResolution(runtime, details = {}) {
  let hook;
  try {
    hook = hookFor(runtime);
  } catch (error) {
    return { recorded: false, error: hookError(error) };
  }
  if (!hook || runtime.dryRun) return { recorded: false, disabled: true };
  try {
    const state = runtime.state;
    const repo = repoName(runtime, hook);
    const run = state?.data?.name ?? basename(state?.dir ?? 'run');
    const records = await readSpool(hook.spool);
    const open = new Map();
    for (const record of records) {
      if (record.repo !== repo || record.run !== run || typeof record.key !== 'string') continue;
      if (record.type === 'incident') open.set(record.key, record);
      else if (record.type === 'resolution') open.delete(record.key);
    }
    if (!open.size) return { recorded: false, resolved: 0 };
    const outcome = details.outcome ?? 'resolved';
    const reason = boundedText(details.reason ?? (outcome === 'abandoned' ? 'run abandoned' : 'run completed'), 200);
    let appended = 0;
    for (const [key, incident] of open) {
      const runId = state?.data?.runId ?? incident.runId ?? null;
      const event = {
        schemaVersion: DECISION_SCHEMA_VERSION,
        type: 'resolution',
        id: hashText(JSON.stringify({ type: 'resolution', key, outcome, runId })),
        key,
        at: new Date().toISOString(),
        producer: 'aloop',
        repo,
        run,
        runId,
        phase: incident.phase ?? null,
        attempt: incident.attempt ?? null,
        revision: incident.revision ?? null,
        outcome,
        reason,
      };
      if (await appendSpool(hook.spool, event)) appended += 1;
    }
    return { recorded: appended > 0, resolved: open.size, appended };
  } catch (error) {
    return { recorded: false, error: hookError(error) };
  }
}
