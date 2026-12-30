/**
 * Why an engine phase failed: capture, redaction, and one-line rendering.
 *
 * A non-zero engine exit stalls the run, and the exit code alone says nothing
 * about the cause. The adapter's final result event and a stderr tail go into
 * the manifest `failure.engine` object so `aloop status` and `aloop inspect`
 * can show the cause. Everything captured is truncated and scrubbed of
 * credential-shaped text; environment variables are never read.
 */

export const RESULT_TEXT_LIMIT = 500;
export const ERROR_TEXT_LIMIT = 200;
export const ERROR_COUNT_LIMIT = 5;
export const AUTO_MODE_UNCHECKED = '[auto_mode_unchecked]';
export const STDERR_TAIL_LINES = 20;
export const STDERR_TAIL_BYTES = 2048;

const REDACTED = '[redacted]';
const SECRET_PATTERNS = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, `$1 ${REDACTED}`],
  // `TOKEN=value`, `api_key: value`, `"password": "value"`
  [
    /\b([\w.-]*(?:token|secret|password|passwd|api[_-]?key|auth|credential)[\w.-]*["']?\s*[=:]\s*)["']?[^\s"',;]+/gi,
    `$1${REDACTED}`,
  ],
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{16,}/g, REDACTED],
  [/\bglpat-[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, REDACTED],
  [/(\w+:\/\/)[^\s/@:]+:[^\s/@]+@/g, `$1${REDACTED}@`],
];

/** Scrub credential-shaped substrings from captured engine text. */
export function redactSecrets(text) {
  return SECRET_PATTERNS.reduce(
    (out, [pattern, replacement]) => out.replace(pattern, /** @type {string} */ (replacement)),
    String(text),
  );
}

/** Redact, then cut to `limit` characters, marking a cut with an ellipsis. */
export function boundedText(value, limit) {
  const text = redactSecrets(typeof value === 'string' ? value : JSON.stringify(value ?? '')).trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

/** The last few lines of stderr, bounded by line count and bytes, redacted. */
export function stderrTail(text, { lines = STDERR_TAIL_LINES, bytes = STDERR_TAIL_BYTES } = {}) {
  const kept = String(text ?? '')
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .slice(-lines)
    .join('\n');
  const tail = kept.length > bytes ? `…${kept.slice(-bytes)}` : kept;
  return redactSecrets(tail);
}

/**
 * Condense a Claude stream-json `result` event. Returns null for any other
 * event. Permission denials keep tool names only, never their inputs.
 */
export function summarizeClaudeResult(event) {
  if (!event || typeof event !== 'object' || event.type !== 'result') return null;
  const detail = {};
  if (typeof event.subtype === 'string') detail.subtype = event.subtype;
  if (typeof event.is_error === 'boolean') detail.isError = event.is_error;
  if (Number.isFinite(event.num_turns)) detail.numTurns = event.num_turns;
  if (typeof event.terminal_reason === 'string') detail.terminalReason = event.terminal_reason;
  if (typeof event.result === 'string' && event.result.trim()) {
    detail.result = boundedText(event.result, RESULT_TEXT_LIMIT);
  }
  if (Array.isArray(event.permission_denials) && event.permission_denials.length) {
    const tools = [
      ...new Set(
        event.permission_denials.map((denial) => denial?.tool_name).filter((name) => typeof name === 'string' && name),
      ),
    ]
      .slice(0, 10)
      .map((name) => boundedText(name, 40));
    detail.permissionDenials = { count: event.permission_denials.length, tools };
  }
  if (Array.isArray(event.errors) && event.errors.length) {
    // Auto mode refusing to check an action is not a failure of the turn; the
    // pipeline lets the phase's postconditions decide (see autoModeUncheckedOnly).
    if (event.errors.every((error) => typeof error === 'string' && error.includes(AUTO_MODE_UNCHECKED))) {
      detail.autoModeUncheckedOnly = true;
    }
    detail.errors = event.errors
      .slice(0, ERROR_COUNT_LIMIT)
      .map((error) => boundedText(typeof error === 'string' ? error : (error?.message ?? error), ERROR_TEXT_LIMIT));
  }
  return detail;
}

/**
 * True when Claude finished its turn and exited non-zero only because auto
 * mode could not check some actions, which therefore did not run.
 */
export function autoModeUncheckedOnly(detail) {
  return Boolean(
    detail?.autoModeUncheckedOnly && detail.subtype === 'success' && detail.terminalReason === 'completed',
  );
}

/** Merge an adapter result summary with a stderr tail; null when neither has content. */
export function buildEngineFailure(detail, stderr) {
  const tail = stderrTail(stderr);
  const out = { ...(detail ?? {}), ...(tail ? { stderrTail: tail } : {}) };
  return Object.keys(out).length ? out : null;
}

/**
 * One human line for a stalled agent entry, e.g.
 * `claude exited 1: is_error, subtype=success, 15 permission denials (Bash)`.
 * Returns null when the entry recorded nothing beyond the exit code.
 */
export function formatEngineFailure(entry) {
  const engine = entry?.failure?.engine;
  if (!engine || typeof engine !== 'object') return null;
  const name = entry.engine?.name ?? 'engine';
  const code = entry.failure.code;
  const lead = entry.failure.timedOut
    ? `${name} timed out`
    : code === null || code === undefined
      ? `${name} failed`
      : `${name} exited ${code}`;
  const parts = [];
  if (engine.isError) parts.push('is_error');
  if (engine.subtype) parts.push(`subtype=${engine.subtype}`);
  if (engine.terminalReason) parts.push(`terminal_reason=${engine.terminalReason}`);
  const denials = engine.permissionDenials;
  if (denials?.count) {
    const tools = denials.tools?.length ? ` (${denials.tools.join(', ')})` : '';
    parts.push(`${denials.count} permission denial${denials.count === 1 ? '' : 's'}${tools}`);
  }
  if (engine.errors?.length) parts.push(`${engine.errors.length} error${engine.errors.length === 1 ? '' : 's'}`);
  if (!parts.length) {
    const first = engine.result ?? engine.stderrTail?.split('\n').at(-1);
    if (first) parts.push(boundedText(first.replace(/\s+/g, ' '), 120));
  }
  return parts.length ? `${lead}: ${parts.join(', ')}` : lead;
}

/**
 * Why a run that threw is stalled, in one line: the usage limit, the engine's own
 * account of the failure, the failed command's last stderr line, or the message.
 */
export function crashReason(error, entry = undefined) {
  if (error?.usageLimit) {
    return boundedText(`${entry?.engine?.name ?? 'engine'} usage limit: ${error.usageLimit.detail}`, 500);
  }
  const engine = formatEngineFailure(entry);
  if (engine) return engine;
  if (error?.command) {
    const lead = error.timedOut ? 'command timed out' : `command failed with exit ${error.code ?? 'unknown'}`;
    const last = String(error.stderr ?? '')
      .split(/\r?\n/)
      .findLast((line) => line.trim());
    return boundedText(`${lead}: ${last?.trim() || error.command}`, 500);
  }
  return boundedText(error?.message ?? String(error), 500) || 'run failed without an error message';
}
