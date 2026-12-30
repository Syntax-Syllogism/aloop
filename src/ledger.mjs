// What each engine consumed across saved runs, the usage limits it hit, and the
// remaining account quota where a vendor exposes it. Everything is derived on
// demand: there is no ledger file, and nothing here chooses an engine.
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from './command.mjs';
import { isUsageApplicable } from './metrics.mjs';
import { detectUsageLimit } from './network.mjs';

const CODEX_FILES = 10;
// How far back to keep looking when none of those holds a reading.
const CODEX_SEARCH_FILES = 100;

const finite = (value) => typeof value === 'number' && Number.isFinite(value);

function emptyEngine(engine) {
  return {
    engine,
    calls: 0,
    tokens: null,
    tokensReported: 0,
    cost: null,
    costReported: 0,
    limitHits: [],
    quota: null,
  };
}

/**
 * Group the engine calls in saved manifests by engine. `tokens` and `cost` sum
 * only what engines reported; `tokensReported` and `costReported` say how many
 * of the `calls` that covers.
 *
 * @param {Array<{name: string, repo?: string, manifest: any}>} runs
 * @param {{since?: number}} [options] Ignore calls that ended before this time (ms).
 *   A quota reading is about the account, so the latest one counts however old.
 */
export function computeLedger(runs, { since } = {}) {
  const engines = new Map();
  const quotas = new Map();
  for (const { name, repo, manifest } of runs) {
    for (const entry of manifest?.phases ?? []) {
      const engine = entry.engine?.name;
      // The judge is a local model, not a metered account.
      if (!engine || entry.role === 'judge' || !isUsageApplicable(entry)) continue;
      const at = entry.completedAt ?? entry.startedAt ?? null;
      if (entry.quota?.windows && (!quotas.has(engine) || String(at) > String(quotas.get(engine).asOf))) {
        quotas.set(engine, { asOf: at, source: 'run', windows: entry.quota.windows });
      }
      if (since !== undefined && !(Date.parse(at) >= since)) continue;
      if (!engines.has(engine)) engines.set(engine, emptyEngine(engine));
      const row = engines.get(engine);
      row.calls += 1;
      if (finite(entry.tokens)) {
        row.tokens = (row.tokens ?? 0) + entry.tokens;
        row.tokensReported += 1;
      }
      if (finite(entry.cost)) {
        row.cost = (row.cost ?? 0) + entry.cost;
        row.costReported += 1;
      }
      const limit = entry.failure?.usageLimit;
      if (limit) {
        row.limitHits.push({
          at: limit.at ?? at,
          run: name,
          ...(repo ? { repo } : {}),
          phase: entry.phase,
          kind: limit.kind,
          // Older manifests kept only the message, which names the reset.
          resetsAt: limit.resetsAt ?? detectUsageLimit(limit.detail ?? '', engine)?.resetsAt ?? null,
          detail: limit.detail,
        });
      }
    }
  }
  // An engine idle in the window still has its saved reading to show.
  for (const engine of quotas.keys()) if (!engines.has(engine)) engines.set(engine, emptyEngine(engine));
  const rows = [...engines.values()].sort((a, b) => a.engine.localeCompare(b.engine));
  for (const row of rows) {
    row.limitHits.sort((a, b) => String(a.at).localeCompare(String(b.at)));
    row.quota = quotas.get(row.engine) ?? null;
  }
  return rows;
}

// Codex files a session under the day it started, and a resumed one stays there,
// so only the modification time says which sessions were written to last.
async function recentCodexSessions(home) {
  const sessions = join(home, 'sessions');
  const names = await readdir(sessions, { recursive: true }).catch(() => []);
  const files = await Promise.all(
    names
      .filter((name) => name.endsWith('.jsonl'))
      .map(async (name) => {
        const path = join(sessions, name);
        const info = await stat(path).catch(() => null);
        return info && { path, mtime: info.mtimeMs };
      }),
  );
  return files
    .filter(Boolean)
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, CODEX_SEARCH_FILES);
}

function codexWindowName(minutes) {
  if (minutes === 300) return 'five_hour';
  if (minutes === 10080) return 'seven_day';
  return `${minutes}m`;
}

function codexWindows(limits) {
  return [limits?.primary, limits?.secondary]
    .filter((window) => finite(window?.used_percent))
    .map((window) => ({
      name: codexWindowName(window.window_minutes),
      usedPercent: Math.round(window.used_percent),
      resetsAt: finite(window.resets_at) ? new Date(window.resets_at * 1000).toISOString() : null,
    }));
}

/**
 * The latest rate-limit reading Codex wrote to its own session logs. That format
 * is Codex's, not a public interface, so anything unexpected yields null.
 */
export async function codexQuota({ home = process.env.CODEX_HOME || join(homedir(), '.codex') } = {}) {
  let latest = null;
  for (const [index, { path, mtime }] of (await recentCodexSessions(home)).entries()) {
    if (latest && index >= CODEX_FILES) break;
    const lines = (await readFile(path, 'utf8').catch(() => '')).split('\n');
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      if (!lines[index].includes('"rate_limits"')) continue;
      try {
        const event = JSON.parse(lines[index]);
        if (event.payload?.type !== 'token_count') continue;
        const windows = codexWindows(event.payload.rate_limits);
        if (!windows.length) continue;
        const asOf = event.timestamp ?? new Date(mtime).toISOString();
        if (!latest || asOf > latest.asOf) latest = { asOf, source: 'codex session log', windows };
        break;
      } catch {
        // A half-written last line: keep looking further up.
      }
    }
  }
  return latest;
}

/** Parse `agy usage --json`. */
export function parseAgyUsage(text) {
  try {
    const report = JSON.parse(text);
    if (report.status !== 'SUCCESS') return null;
    const windows = (report.command?.data?.groups ?? [])
      .flatMap((group) => group.buckets ?? [])
      .filter((bucket) => finite(bucket.remaining_fraction))
      .map((bucket) => ({
        name: bucket.id,
        usedPercent: Math.round((1 - bucket.remaining_fraction) * 100),
        resetsAt: bucket.reset_time || null,
      }));
    return windows.length ? windows : null;
  } catch {
    return null;
  }
}

/**
 * Ask agy for the account's quota. It runs no model turn. The command runner
 * finds the `.cmd` and `.ps1` shims that agy can be installed as on Windows.
 *
 * @param {{run?: typeof runCommand, now?: () => number, [option: string]: unknown}} [options] Further
 *   options go to the command runner.
 */
export async function agyQuota({ run = runCommand, now = Date.now, ...commandOptions } = {}) {
  try {
    const { stdout } = await run('agy', ['usage', '--json'], { timeoutMs: 30_000, ...commandOptions });
    const windows = parseAgyUsage(stdout);
    return windows ? { asOf: new Date(now()).toISOString(), source: 'agy usage', windows } : null;
  } catch {
    return null;
  }
}

/** Engines that report remaining quota somewhere; the others expose none. */
export const QUOTA_SOURCES = {
  claude: 'no reading saved yet',
  codex: 'no reading in recent Codex session logs',
  agy: 'not read (use --live)',
};

/**
 * The ledger for saved runs, with quota readings attached.
 *
 * @param {Array<{name: string, repo?: string, manifest: any}>} runs
 * @param {{since?: number, live?: boolean, codex?: typeof codexQuota, agy?: typeof agyQuota}} [options]
 */
export async function usageLedger(runs, { since, live = false, codex = codexQuota, agy = agyQuota } = {}) {
  const rows = computeLedger(runs, { since });
  // Codex and agy readings come from outside the manifests, so an engine with no
  // call in the window is looked up too, and listed if it has one.
  const listed = new Set(rows.map((row) => row.engine));
  const idle = since === undefined ? [] : computeLedger(runs).filter((row) => !listed.has(row.engine));
  for (const row of idle) rows.push(emptyEngine(row.engine));
  for (const row of rows) {
    if (row.engine === 'codex') row.quota = (await codex()) ?? row.quota;
    if (row.engine === 'agy' && live) {
      const reading = await agy();
      if (reading) row.quota = reading;
      else row.liveUnavailable = true;
    }
  }
  return rows.filter((row) => row.calls || row.quota).sort((a, b) => a.engine.localeCompare(b.engine));
}
