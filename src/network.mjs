// Codex `exec` prints its own diagnostics at the start of a line, interleaved
// with the output of the commands it runs. Anchoring its patterns there keeps a
// file, diff, or grep result that merely mentions a diagnostic from counting.
const CODEX_PREFIX = String.raw`^(?:ERROR|WARN(?:ING)?)\b:?.*?`;
const CODEX_NETWORK =
  'waiting for network|failed to connect to Responses WebSocket|Connection failed: error sending request|No such host is known|os error 11001|stream disconnected before completion';

/** @type {Array<[string | null, 'lost' | 'retrying', RegExp]>} */
const SIGNALS = [
  [null, 'lost', /\b(?:getaddrinfo\s+ENOTFOUND|EAI_AGAIN|Could not resolve host|npm (?:ERR!|error) network)\b/i],
  ['codex', 'retrying', new RegExp(String.raw`${CODEX_PREFIX}Reconnecting\.\.\.\s*\d+/\d+`, 'i')],
  [
    'codex',
    'lost',
    new RegExp(
      String.raw`${CODEX_PREFIX}(?:${CODEX_NETWORK})|^(?:No such host is known|\(os error 11001\)|stream disconnected before completion)`,
      'i',
    ),
  ],
  // Claude diagnostics reported by the CLI, currently covered by string fixtures only.
  [
    'claude',
    'lost',
    /API Error: (?:Connection error|Request timed out)|Unable to connect to API|\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed)\b/i,
  ],
];

/** @type {Array<[string, RegExp]>} */
const USAGE_LIMITS = [
  ['codex', /^ERROR:?\s*You(?:'|’)ve hit your usage limit\b/i],
  [
    'claude',
    /^(?:Claude AI usage limit reached|(?:Claude )?usage limit reached|(?:5-hour|session|weekly|Opus|Sonnet) limit reached|You(?:'|’)ve (?:hit|reached) your (?:usage |session |weekly )?limit)\b/i,
  ],
];

export function detectNetworkSignal(line, engineName) {
  if (engineName === 'codex' && /failed to decode models response/i.test(line)) return null;
  for (const [engine, kind, pattern] of SIGNALS) {
    if ((engine === null || engine === engineName) && pattern.test(line)) {
      return { kind, detail: line.trim() };
    }
  }
  return null;
}

function resetTime(line) {
  const epoch = /\|(\d{10})\s*$/.exec(line);
  if (epoch) return formatClock(Number(epoch[1]) * 1000);
  return /\b(?:try again at|resets?(?: at)?)\s+([^.,]+?)\s*(?:[.,]|$)/i.exec(line)?.[1] ?? null;
}

/** Recognize an engine's own usage-limit message and the reset time it names, if any. */
export function detectUsageLimit(line, engineName) {
  for (const [engine, pattern] of USAGE_LIMITS) {
    if (engine === engineName && pattern.test(line)) return { detail: line.trim(), resetsAt: resetTime(line) };
  }
  return null;
}

export function formatClock(ms) {
  const date = new Date(ms);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

export function formatNetworkStatus(network) {
  const lost = `lost at ${formatClock(network.lostAt)} in ${network.phase} (${network.detail})`;
  return network.restoredAt ? `${lost}, restored at ${formatClock(network.restoredAt)}` : lost;
}

export function formatUsageLimitStatus(limit) {
  const resets = limit.resetsAt ? `, resets at ${limit.resetsAt}` : '';
  return `${limit.source} hit at ${formatClock(limit.at)} in ${limit.phase}${resets} (${limit.detail})`;
}

function recoveryDuration(ms) {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  return `${minutes ? `${minutes}m ` : ''}${seconds % 60}s`;
}

const TOOL_TYPES = /^(?:user|tool_use|tool_result|command_execution|file_change|mcp_tool_call|web_search)$/;

// Strings an engine reports about itself. Tool calls and their results (file
// contents, command output, diffs) are skipped: they can quote any diagnostic.
function* diagnosticStrings(value) {
  if (typeof value === 'string') {
    yield* value.split(/[\r\n]+/);
    return;
  }
  if (!value || typeof value !== 'object') return;
  if (TOOL_TYPES.test(value.type ?? '') || TOOL_TYPES.test(value.item?.type ?? '')) return;
  for (const [key, child] of Object.entries(value)) {
    if (key !== 'tool_use_result') yield* diagnosticStrings(child);
  }
}

function parseEvent(line) {
  if (!line.trimStart().startsWith('{')) return null;
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function firstMatch(candidates, detect) {
  for (const candidate of candidates) {
    const match = detect(candidate);
    if (match) return match;
  }
  return null;
}

export function createNetworkMonitor({
  name,
  persist,
  persistUsageLimit = /** @type {(snapshot: object) => Promise<unknown> | unknown} */ (async () => {}),
  log,
  now = Date.now,
  resumePhase = (phase) => phase,
}) {
  let current = null;
  let limit = null;
  let phaseStart = null;
  let writes = Promise.resolve();
  let queued = null;
  let writeError;

  function enqueue(write) {
    writes = writes.then(write).catch((error) => {
      writeError ??= error;
    });
  }

  function save() {
    if (current === queued || !current) return;
    const snapshot = current;
    queued = snapshot;
    enqueue(() => persist(snapshot));
  }

  return {
    current(startedAt) {
      return phaseStart === startedAt ? current : null;
    },
    observe(phase, source, startedAt, engine = null) {
      if (current?.phase !== phase || current.source !== source || phaseStart !== startedAt) current = null;
      if (limit?.phase !== phase || limit.source !== source || phaseStart !== startedAt) limit = null;
      phaseStart = startedAt;
      const pending = { stdout: '', stderr: '' };
      const observeLine = (raw, stream) => {
        const line = raw.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').trim();
        if (!line) return;
        const event = parseEvent(line);
        const diagnosticEvent =
          !event ||
          engine !== 'claude' ||
          ['system', 'api_error', 'error'].includes(event.type) ||
          (event.type === 'result' && event.is_error === true);
        let candidates = [line];
        if (event) candidates = diagnosticEvent ? [...diagnosticStrings(event)] : [];
        const at = now();
        const usage = engine ? firstMatch(candidates, (candidate) => detectUsageLimit(candidate, engine)) : null;
        if (usage) {
          if (limit) return;
          limit = {
            phase,
            source,
            at: new Date(at).toISOString(),
            resetsAt: usage.resetsAt,
            detail: usage.detail.slice(0, 300),
          };
          const resets = limit.resetsAt ? ` It resets at ${limit.resetsAt};` : '';
          log(`[${formatClock(at)}] ⚠ usage: ${source} hit its usage limit.${resets} resume the run after the reset.`);
          const snapshot = limit;
          enqueue(() => persistUsageLimit(snapshot));
          return;
        }
        const signal = firstMatch(candidates, (candidate) => detectNetworkSignal(candidate, engine));
        if (signal) {
          const alreadyLost = current && !current.restoredAt;
          const timestamp = new Date(at).toISOString();
          current = {
            phase,
            source,
            lostAt: alreadyLost ? current.lostAt : timestamp,
            lastSignalAt: timestamp,
            restoredAt: null,
            detail: signal.detail.slice(0, 300),
          };
          if (!alreadyLost) {
            log(
              `[${formatClock(at)}] ⚠ network: ${source} lost its connection (${current.detail}). The run keeps waiting.`,
            );
            save();
          }
        } else if (
          current &&
          !current.restoredAt &&
          stream === 'stdout' &&
          !event?.is_error &&
          !event?.error &&
          !/^(?:error\b|warn(?:ing)?\b|fatal\b)|failed to decode models response/i.test(line) &&
          !/^(?:error|init|system|.*\.(?:started|failed))$/.test(event?.type ?? '')
        ) {
          current = { ...current, restoredAt: new Date(at).toISOString() };
          log(
            `[${formatClock(at)}] network: connection restored after ${recoveryDuration(at - Date.parse(current.lostAt))}`,
          );
          save();
        }
      };
      return {
        write(text, stream) {
          const lines = (pending[stream] + text).split(/\r\n|[\r\n]/);
          pending[stream] = lines.pop();
          for (const line of lines) observeLine(line, stream);
        },
        async end() {
          for (const stream of ['stdout', 'stderr']) observeLine(pending[stream], stream);
          save();
          await writes;
          if (writeError) throw writeError;
        },
      };
    },
    failure(phase, startedAt) {
      if (phaseStart !== startedAt) return null;
      if (limit?.phase === phase) {
        const reset = limit.resetsAt ? ` at ${limit.resetsAt}` : '';
        return `${phase} failed: ${limit.source} usage limit reached (${limit.detail}). Wait for the reset${reset}, then resume with: aloop --resume --name ${name} --from ${resumePhase(phase)}`;
      }
      if (current?.phase !== phase) return null;
      if (current.restoredAt && now() - Date.parse(current.lastSignalAt) > 120_000) return null;
      const resume = `aloop --resume --name ${name}${current.source === 'setup' ? '' : ` --from ${resumePhase(phase)}`}`;
      return `${phase} failed: network connection lost (${current.source}: ${current.detail}). Check the connection, then resume with: ${resume}`;
    },
  };
}
