/** @type {Array<[string | null, 'lost' | 'retrying', RegExp]>} */
const SIGNALS = [
  [null, 'lost', /\b(?:getaddrinfo\s+ENOTFOUND|EAI_AGAIN|Could not resolve host|npm (?:ERR!|error) network)\b/i],
  [
    'codex',
    'lost',
    /waiting for network|failed to connect to Responses WebSocket|Connection failed: error sending request|No such host is known|os error 11001|stream disconnected before completion/i,
  ],
  ['codex', 'retrying', /Reconnecting\.\.\.\s*\d+\/\d+/i],
  // Claude diagnostics reported by the CLI, currently covered by string fixtures only.
  [
    'claude',
    'lost',
    /API Error: (?:Connection error|Request timed out)|Unable to connect to API|\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed)\b/i,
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

export function formatClock(ms) {
  const date = new Date(ms);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

export function formatNetworkStatus(network) {
  const lost = `lost at ${formatClock(network.lostAt)} in ${network.phase} (${network.detail})`;
  return network.restoredAt ? `${lost}, restored at ${formatClock(network.restoredAt)}` : lost;
}

function recoveryDuration(ms) {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  return `${minutes ? `${minutes}m ` : ''}${seconds % 60}s`;
}

function* outputStrings(value) {
  if (typeof value === 'string') yield* value.split(/[\r\n]+/);
  else if (value && typeof value === 'object') {
    for (const child of Object.values(value)) yield* outputStrings(child);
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

export function createNetworkMonitor({ name, persist, log, now = Date.now, resumePhase = (phase) => phase }) {
  let current = null;
  let phaseStart = null;
  let writes = Promise.resolve();
  let queued = null;
  let writeError;

  function save() {
    if (current === queued || !current) return;
    const snapshot = current;
    queued = snapshot;
    writes = writes
      .then(() => persist(snapshot))
      .catch((error) => {
        writeError ??= error;
      });
  }

  return {
    current(startedAt) {
      return phaseStart === startedAt ? current : null;
    },
    observe(phase, source, startedAt, engine = null) {
      if (current?.phase !== phase || current.source !== source || phaseStart !== startedAt) current = null;
      phaseStart = startedAt;
      const pending = { stdout: '', stderr: '' };
      const observeLine = (raw, stream) => {
        const line = raw.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').trim();
        if (!line) return;
        const event = parseEvent(line);
        const candidates = event ? outputStrings(event) : [line];
        let signal;
        for (const candidate of candidates) {
          signal = detectNetworkSignal(candidate, engine);
          if (signal) break;
        }
        const at = now();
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
      if (phaseStart !== startedAt || current?.phase !== phase) return null;
      if (current.restoredAt && now() - Date.parse(current.lastSignalAt) > 120_000) return null;
      const resume = `aloop --resume --name ${name}${current.source === 'setup' ? '' : ` --from ${resumePhase(phase)}`}`;
      return `${phase} failed: network connection lost (${current.source}: ${current.detail}). Check the connection, then resume with: ${resume}`;
    },
  };
}
