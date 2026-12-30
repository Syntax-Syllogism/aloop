/** @typedef {import('./types.js').Adapter} Adapter */
/** @typedef {import('./types.js').Config} Config */
/** @typedef {import('./types.js').Engine} Engine */
/** @typedef {import('./types.js').PhaseDescriptor} PhaseDescriptor */

/**
 * Engine adapters.
 *
 * Every adapter turns the same request — a prompt, a working directory, and a
 * set of extra writable directories — into one CLI invocation. That is the
 * entire portability story: phases, prompts, and the verdict contract are
 * shared, and only this file knows which vendor is running.
 *
 * Adapters deliberately do not parse stdout for *results*. Steps communicate by
 * writing files the runner reads, because stdout formats are per-vendor and
 * change between releases while a JSON file on disk does not.
 *
 * Rendering progress is the one exception, and it stays here for the same
 * reason: only this file knows a vendor's stdout format. An adapter may expose
 * `createRenderer()` to turn its stdout into human-readable lines; the runner
 * treats the result as opaque text.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from './command.mjs';
import { boundedText, RESULT_TEXT_LIMIT, summarizeClaudeResult } from './failure.mjs';

/** Fields worth showing for a tool call, most specific first. */
const toolSummaryFields = ['command', 'file_path', 'pattern', 'path', 'url', 'description', 'prompt'];

export const PERMISSIONS = Object.freeze({
  READ_ONLY: 'read-only',
  WRITE_WORKTREE: 'write-worktree',
  PUBLISH: 'publish',
});

/** Resolve a phase permission conservatively for adapters and BYO engines. */
export function permissionLevel(permissions) {
  const requested = Array.isArray(permissions) ? permissions : [];
  if (requested.includes(PERMISSIONS.READ_ONLY)) return PERMISSIONS.READ_ONLY;
  if (requested.includes(PERMISSIONS.WRITE_WORKTREE)) return PERMISSIONS.WRITE_WORKTREE;
  if (requested.includes(PERMISSIONS.PUBLISH)) return PERMISSIONS.PUBLISH;
  return PERMISSIONS.READ_ONLY;
}

function condense(text, limit = 120) {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}\u2026` : flat;
}

function summarizeToolInput(input) {
  if (!input || typeof input !== 'object') return '';
  for (const field of toolSummaryFields) {
    if (typeof input[field] === 'string' && input[field].trim()) return condense(input[field]);
  }
  return '';
}

/**
 * Summarize an agy tool call's parameters.
 *
 * agy names its parameters differently from Claude (`CommandLine`, `AbsolutePath`,
 * …), so try the most descriptive keys first and fall back to the first string
 * value — robust to tools this list has never seen.
 */
function summarizeAgyParams(params) {
  if (!params || typeof params !== 'object') return '';
  const preferred = ['CommandLine', 'Command', 'AbsolutePath', 'FilePath', 'Path', 'Query', 'Url', 'Pattern'];
  for (const key of preferred) {
    if (typeof params[key] === 'string' && params[key].trim()) return condense(params[key]);
  }
  for (const value of Object.values(params)) {
    if (typeof value === 'string' && value.trim()) return condense(value);
  }
  return '';
}

/**
 * Summarize a Gemini tool call's parameters.
 *
 * Gemini's built-in tools use the descriptive keys the shared summarizer already
 * knows (`command`, `file_path`, `path`, `pattern`, `url`, …); an MCP tool may
 * use anything, so fall back to the first string value — robust to tools this
 * list has never seen, the same shape as `summarizeAgyParams`.
 */
function summarizeGeminiParams(params) {
  if (!params || typeof params !== 'object') return '';
  const known = summarizeToolInput(params);
  if (known) return known;
  for (const value of Object.values(params)) {
    if (typeof value === 'string' && value.trim()) return condense(value);
  }
  return '';
}

function cliVersion(command) {
  return async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'aloop-version-'));
    try {
      return (await runCommand(command, ['--version'], { cwd, timeoutMs: 5000 })).stdout.trim();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  };
}

function renderClaudeBlock(block) {
  if (block.type === 'text') return block.text?.trim() ? `${block.text.trimEnd()}\n` : '';
  if (block.type === 'thinking') return '  \u00b7 thinking\n';
  if (block.type === 'tool_use') {
    const detail = summarizeToolInput(block.input);
    return `  \u2192 ${block.name}${detail ? ` ${detail}` : ''}\n`;
  }
  return '';
}

/**
 * Turn one Claude stream-json event into the line a watching human wants.
 *
 * Unrecognized events render as nothing rather than raw JSON: the vendor adds
 * event types between releases, and a log that dumps every one of them is as
 * unreadable as no log at all.
 */
export function renderClaudeEvent(event) {
  if (event.type === 'assistant') return (event.message?.content ?? []).map(renderClaudeBlock).join('');
  if (event.type === 'user') {
    return (event.message?.content ?? [])
      .filter((block) => block.type === 'tool_result' && block.is_error)
      .map((block) => `  \u2717 ${condense(String(block.content ?? 'tool call failed'), 160)}\n`)
      .join('');
  }
  if (event.type === 'system' && event.subtype === 'init') {
    return `  \u00b7 session ${String(event.session_id ?? '').slice(0, 8)}${event.model ? ` model ${event.model}` : ''}\n`;
  }
  if (event.type === 'system' && event.subtype === 'permission_denied') {
    return `  \u26a0 permission denied: ${event.tool_name ?? 'tool'}\n`;
  }
  if (event.type === 'result') {
    const turns = event.num_turns ? ` ${event.num_turns} turns` : '';
    const seconds = event.duration_ms ? ` ${Math.round(event.duration_ms / 1000)}s` : '';
    return `  ${event.is_error ? '\u2717 failed' : '\u2713 done'}${turns}${seconds}\n`;
  }
  return '';
}

/**
 * Turn one agy stream-json event into the line a watching human wants.
 *
 * agy's events are `init` (session), `step_update` (per-step progress: user
 * input, agent text deltas, tool calls), and `result` (final status). As with
 * the Claude renderer, an unrecognized shape renders as nothing rather than raw
 * JSON — notably the enormous `init` tool list is collapsed to one line.
 */
export function renderAgyEvent(event) {
  if (event.event === 'init') {
    const id = String(event.conversation_id ?? '').slice(0, 8);
    const model = event.init?.model;
    return `  · session ${id}${model ? ` model ${model}` : ''}\n`;
  }
  if (event.event === 'step_update') {
    const step = event.step_update ?? {};
    // Assistant text arrives as deltas; stream them through verbatim.
    if (step.step_type === 'agent_response' && typeof step.text_delta === 'string') return step.text_delta;
    if (step.step_type === 'tool') {
      if (step.state === 'ACTIVE') {
        const detail = summarizeAgyParams(step.tool_info?.parameters);
        return `  → ${step.tool_name ?? 'tool'}${detail ? ` ${detail}` : ''}\n`;
      }
      if (step.state === 'DONE' && step.tool_info?.error) {
        return `  ✗ ${condense(String(step.tool_info.error), 160)}\n`;
      }
    }
    return '';
  }
  if (event.event === 'result') {
    const result = event.result ?? {};
    const turns = result.num_turns ? ` ${result.num_turns} turn${result.num_turns === 1 ? '' : 's'}` : '';
    const seconds = result.duration_seconds ? ` ${Math.round(result.duration_seconds)}s` : '';
    if (result.status && result.status !== 'SUCCESS') {
      const why = result.error ? `: ${condense(String(result.error), 160)}` : '';
      return `  ✗ ${String(result.status).toLowerCase()}${why}${turns}${seconds}\n`;
    }
    return `  ✓ done${turns}${seconds}\n`;
  }
  return '';
}

/**
 * Turn one Gemini stream-json event into the line a watching human wants.
 *
 * Gemini tags each event with `type` (like Claude, unlike agy's `event`). The
 * headless stream emits `init` (session), `message` (user/assistant turns —
 * assistant text streams as deltas), `tool_use` (a tool the model invoked, with
 * `tool_name`/`parameters`), `tool_result` (its outcome, `status` success|error
 * with an `error.message`), `error` (non-fatal warnings and system errors), and
 * `result` (final status, token counts under `stats`). Tool activity and tool
 * or system failures are surfaced so a long phase stays watchable; a successful
 * tool result is not — its full output would bury the log, exactly as the
 * claude and agy renderers omit theirs. An unrecognized shape renders as nothing
 * rather than raw JSON, so the enormous init payload and any event a future
 * release adds stay out of the log.
 */
export function renderGeminiEvent(event) {
  if (event.type === 'init') {
    const id = String(event.session_id ?? '').slice(0, 8);
    const model = event.model;
    return `  · session ${id}${model ? ` model ${model}` : ''}\n`;
  }
  if (event.type === 'message') {
    // Assistant text arrives as deltas; stream them through verbatim. The user
    // turn is the prompt aloop already wrote, so echoing it back is noise.
    if (event.role !== 'assistant' || typeof event.content !== 'string') return '';
    return event.content;
  }
  if (event.type === 'tool_use') {
    const detail = summarizeGeminiParams(event.parameters);
    return `  → ${event.tool_name ?? 'tool'}${detail ? ` ${detail}` : ''}\n`;
  }
  if (event.type === 'tool_result') {
    // Only failures are worth a line; a successful result's `output` is the
    // tool's full stdout and belongs in the phase's files, not the run log.
    if (event.status !== 'error') return '';
    const message = event.error?.message ?? event.output ?? 'tool call failed';
    return `  ✗ ${condense(String(message), 160)}\n`;
  }
  if (event.type === 'error') {
    // Non-fatal warnings and system errors — a warning is marked, not dropped,
    // so a stall or a blocked turn is visible while the phase runs.
    const mark = event.severity === 'warning' ? '⚠' : '✗';
    return `  ${mark} ${condense(String(event.message ?? 'error'), 160)}\n`;
  }
  if (event.type === 'result') {
    const stats = event.stats ?? {};
    const calls = stats.tool_calls ? ` ${stats.tool_calls} tool call${stats.tool_calls === 1 ? '' : 's'}` : '';
    const seconds = stats.duration_ms ? ` ${Math.round(stats.duration_ms / 1000)}s` : '';
    if (event.status && event.status !== 'success') {
      const why = event.error?.message ? `: ${condense(String(event.error.message), 160)}` : '';
      return `  ✗ ${String(event.status).toLowerCase()}${why}${calls}${seconds}\n`;
    }
    return `  ✓ done${calls}${seconds}\n`;
  }
  return '';
}

/**
 * Summarize an opencode tool call's input. Its built-in tools take
 * `command`, `filePath`, `pattern`, `path`, `url`; anything else falls back to
 * the first string value, the same shape as the agy and Gemini summarizers.
 */
function summarizeOpencodeInput(input) {
  if (!input || typeof input !== 'object') return '';
  const known = summarizeToolInput(input);
  if (known) return known;
  if (typeof input.filePath === 'string' && input.filePath.trim()) return condense(input.filePath);
  for (const value of Object.values(input)) {
    if (typeof value === 'string' && value.trim()) return condense(value);
  }
  return '';
}

/**
 * Turn one opencode `run --format json` event into the line a watching human
 * wants.
 *
 * opencode tags each event with `type`: `step_start` and `step_finish` bracket
 * one model turn (the finish carries its token counts and cost), `text` holds
 * a whole assistant text part, `tool_use` a finished tool call with its input
 * and status, and `error` a session error such as an exhausted free tier or a
 * provider with no route. Successful tool output is left out, as in the other
 * renderers; an unrecognized shape renders as nothing.
 */
export function renderOpencodeEvent(event) {
  const part = event.part ?? {};
  if (event.type === 'text') {
    const text = typeof part.text === 'string' ? part.text.trimEnd() : '';
    return text ? `${text}\n` : '';
  }
  if (event.type === 'reasoning') return '  \u00b7 thinking\n';
  if (event.type === 'tool_use') {
    const state = part.state ?? {};
    const detail = summarizeOpencodeInput(state.input);
    const call = `  \u2192 ${part.tool ?? 'tool'}${detail ? ` ${detail}` : ''}\n`;
    if (state.status !== 'error') return call;
    return `${call}  \u2717 ${condense(String(state.error ?? state.output ?? 'tool call failed'), 160)}\n`;
  }
  if (event.type === 'error') return `  \u2717 ${condense(opencodeErrorMessage(event), 160)}\n`;
  return '';
}

function opencodeErrorMessage(event) {
  const error = event.error ?? {};
  const message = error.message ?? error.data?.message ?? error.name ?? error.type ?? 'error';
  const kind = error.type ?? error.name;
  return kind && kind !== message ? `${kind}: ${message}` : String(message);
}

/** Condense an opencode `error` event for the manifest; null for any other event. */
export function summarizeOpencodeError(event) {
  if (!event || typeof event !== 'object' || event.type !== 'error') return null;
  return { isError: true, result: boundedText(opencodeErrorMessage(event), RESULT_TEXT_LIMIT) };
}

/**
 * opencode reports usage per model turn (`step_finish`), not once at the end,
 * so the phase total is the sum of every turn's tokens and cost.
 */
function createOpencodeRenderer() {
  const renderer = createJsonlRenderer(
    (event) => {
      if (event.type === 'step_finish') {
        const tokens = event.part?.tokens ?? {};
        const turn = ['input', 'output', 'reasoning']
          .map((field) => Number(tokens[field]))
          .filter(Number.isFinite)
          .reduce((sum, value) => sum + value, 0);
        if (turn || Number.isFinite(event.part?.cost)) {
          total = {
            tokens: (total?.tokens ?? 0) + turn,
            cost: (total?.cost ?? 0) + (Number.isFinite(event.part?.cost) ? event.part.cost : 0),
          };
        }
      }
      return renderOpencodeEvent(event);
    },
    { summarizeResult: summarizeOpencodeError },
  );
  let total = null;
  return { ...renderer, usage: () => total };
}

/**
 * Line-buffer a JSONL stream and render each complete event.
 *
 * Chunks split mid-line, so the tail is held until its newline arrives. A line
 * that is not JSON passes through untouched — that is how a vendor warning
 * printed alongside the stream still reaches the log.
 *
 * `summarizeResult`, when given, condenses the final result event so a failed
 * exit can record why; it is exposed through `failure()`.
 */
export function createJsonlRenderer(
  renderEvent,
  { summarizeResult, readQuota } = /** @type {{
    summarizeResult?: (event: any) => object | null,
    readQuota?: (event: any) => import('./types.js').Quota | null,
  }} */ ({}),
) {
  let pending = '';
  let quota = null;
  let usage = null;
  let failure = null;
  const recordUsage = (event) => {
    if (!event || typeof event !== 'object') return;
    // Gemini reports token counts under `stats` rather than `usage`; check it
    // before falling back to the event itself so its totals are not lost.
    const source = event.usage ?? event.result?.usage ?? event.stats ?? event.result?.stats ?? event;
    if (!source || typeof source !== 'object') return;
    const tokenValues = [
      source.tokens,
      source.total_tokens,
      source.totalTokens,
      source.input_tokens !== undefined && source.output_tokens !== undefined
        ? Number(source.input_tokens) + Number(source.output_tokens)
        : undefined,
      source.prompt_tokens !== undefined && source.completion_tokens !== undefined
        ? Number(source.prompt_tokens) + Number(source.completion_tokens)
        : undefined,
    ].filter((value) => Number.isFinite(value));
    const cost = [event.usage, event.result?.usage, event]
      .filter((candidate) => candidate && typeof candidate === 'object')
      .flatMap((candidate) => [candidate.cost, candidate.total_cost, candidate.totalCost, candidate.total_cost_usd])
      .find((value) => Number.isFinite(value));
    if (tokenValues.length || cost !== undefined) {
      usage = {
        ...(tokenValues.length
          ? { tokens: tokenValues.at(-1) }
          : usage?.tokens !== undefined
            ? { tokens: usage.tokens }
            : {}),
        ...(cost !== undefined ? { cost } : usage?.cost !== undefined ? { cost: usage.cost } : {}),
      };
    }
  };
  const renderLine = (line) => {
    if (!line.trim()) return '';
    try {
      const event = JSON.parse(line);
      recordUsage(event);
      quota = readQuota?.(event) ?? quota;
      failure = summarizeResult?.(event) ?? failure;
      return renderEvent(event);
    } catch {
      return `${line}\n`;
    }
  };
  return {
    write(text) {
      pending += text;
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      return lines.map(renderLine).join('');
    },
    end() {
      const rest = pending;
      pending = '';
      return renderLine(rest);
    },
    usage() {
      return usage;
    },
    /** The engine's latest report of the account's remaining quota, if it sends one. */
    quota() {
      return quota;
    },
    /** The adapter's condensed final result event, kept to explain a failed exit. */
    failure() {
      return failure;
    },
  };
}

/** A renderer for engines whose stdout is already meant to be read. */
/** @returns {import('./types.js').Renderer} */
export function passthroughRenderer() {
  return { write: (text) => text, end: () => '' };
}

/**
 * npm commonly installs agent CLIs as Windows .cmd/.ps1 shims. Keep prompts
 * off argv so cmd.exe never truncates or interprets their newlines and shell
 * metacharacters. stdin bypasses the shim unchanged.
 */
function promptOverStdin(command, args, prompt) {
  return { command, args, input: prompt };
}

/** @type {Adapter} */
const claudeAdapter = {
  name: 'claude',
  agentSupport: 'native',
  version: cliVersion('claude'),
  efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  command({
    prompt,
    addDirs,
    permissions,
    artifactOnly = false,
    agent = /** @type {import('./types.js').Agent} */ ({}),
  }) {
    // `auto`, not `acceptEdits`, is used for worktree-writing and
    // artifact-only phases: under acceptEdits a non-interactive `-p` run
    // auto-denies every Bash call, because there is no one to answer the
    // prompt it raises. Phases that have to build, test, and commit then spin
    // until the timeout kills them.
    // stream-json, not text: `--output-format text` withholds every byte until
    // the process exits, so a phase that runs for half an hour looks identical
    // to one that has hung. stream-json emits an event per step, which
    // `createRenderer` turns back into readable lines.
    const canWrite = permissionLevel(permissions) === PERMISSIONS.WRITE_WORKTREE || artifactOnly;
    const permissionMode = canWrite ? 'auto' : 'plan';
    const args = ['-p', '--permission-mode', permissionMode, '--output-format', 'stream-json', '--verbose'];
    if (agent.agent) args.push('--agent', agent.agent);
    if (agent.model) args.push('--model', agent.model);
    if (agent.effort) args.push('--effort', agent.effort);
    for (const dir of addDirs) args.push('--add-dir', dir);
    return promptOverStdin('claude', args, prompt);
  },
  createRenderer: () =>
    createJsonlRenderer(renderClaudeEvent, { summarizeResult: summarizeClaudeResult, readQuota: claudeQuota }),
};

/**
 * The account windows in Claude's `rate_limit_event`: the share of each used so
 * far (`utilization`, 0 to 1) and when it resets (epoch seconds).
 *
 * @returns {import('./types.js').Quota | null}
 */
function claudeQuota(event) {
  if (event?.type !== 'rate_limit_event') return null;
  const info = event.rate_limit_info;
  const windows = Object.entries(info?.unifiedWindows ?? (info?.rateLimitType ? { [info.rateLimitType]: info } : {}))
    .filter(([, window]) => Number.isFinite(window?.utilization))
    .map(([name, window]) => ({
      name,
      usedPercent: Math.round(window.utilization * 100),
      resetsAt: Number.isFinite(window.resetsAt) ? new Date(window.resetsAt * 1000).toISOString() : null,
    }));
  return windows.length ? { windows } : null;
}

/** @type {Adapter} */
const codexAdapter = {
  name: 'codex',
  agentSupport: 'inline',
  // Codex's Windows sandbox protects the linked worktree's git dir even when
  // it is passed via --add-dir, so `git commit` fails there with index.lock
  // denied. The runner commits a successful writer's changes instead.
  runnerCommits: process.platform === 'win32',
  version: cliVersion('codex'),
  efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  command({
    prompt,
    cwd,
    addDirs,
    permissions,
    artifactOnly = false,
    agent = /** @type {import('./types.js').Agent} */ ({}),
  }) {
    const canWrite = permissionLevel(permissions) === PERMISSIONS.WRITE_WORKTREE || artifactOnly;
    const sandbox = canWrite ? 'workspace-write' : 'read-only';
    const args = ['exec', '-', '--sandbox', sandbox, '--cd', cwd];
    if (agent.model) args.push('--model', agent.model);
    if (agent.effort) args.push('-c', `model_reasoning_effort=${JSON.stringify(agent.effort)}`);
    for (const dir of addDirs) args.push('--add-dir', dir);
    return promptOverStdin('codex', args, prompt);
  },
  // `codex exec` prints its own total last on stderr: "tokens used", then the
  // uncached input plus output. It reports no cost.
  usage({ stderr = '' } = {}) {
    const match = /(?:^|\n)tokens used\r?\n(\d[\d,]*)\s*$/.exec(stderr);
    return match ? { tokens: Number(match[1].replaceAll(',', '')) } : undefined;
  },
};

/** @type {Adapter} */
const agyAdapter = {
  name: 'agy',
  agentSupport: 'native',
  version: cliVersion('agy'),
  efforts: ['low', 'medium', 'high'],
  command({
    prompt,
    addDirs,
    timeoutMs,
    permissions,
    artifactOnly = false,
    agent = /** @type {import('./types.js').Agent} */ ({}),
  }) {
    // `--dangerously-skip-permissions`, not bare `accept-edits`: in headless
    // `--print` mode agy cannot prompt for the `command` permission its Bash-
    // style tools need, so it auto-denies the first one and exits 0 having done
    // nothing — the phase then "completes" instantly with an empty log. This is
    // agy's equivalent of the claude adapter's `--permission-mode auto` above;
    // agy has no `auto` mode (`--mode` is accept-edits|plan only).
    //
    // stream-json, not the default `text`: agy's text output withholds every
    // byte until the process exits, so a multi-minute phase is indistinguishable
    // from a hang (the run log shows only the header). stream-json emits an
    // event per step, which `createRenderer` turns back into readable lines —
    // same reasoning as the claude adapter above.
    const canWrite = permissionLevel(permissions) === PERMISSIONS.WRITE_WORKTREE || artifactOnly;
    const args = ['--print', prompt, '--mode', canWrite ? 'accept-edits' : 'plan', '--output-format', 'stream-json'];
    if (canWrite) args.splice(4, 0, '--dangerously-skip-permissions');
    if (agent.agent) args.push('--agent', agent.agent);
    if (agent.model) args.push('--model', agent.model);
    if (agent.effort) args.push('--effort', agent.effort);
    if (timeoutMs) args.push('--print-timeout', `${Math.ceil(timeoutMs / 1000)}s`);
    for (const dir of addDirs) args.push('--add-dir', dir);
    return { command: 'agy', args };
  },
  createRenderer: () => createJsonlRenderer(renderAgyEvent),
};

/** @type {Adapter} */
const geminiAdapter = {
  name: 'gemini',
  agentSupport: 'delegate',
  delegatePrompt: (prompt, agentName) =>
    `@${agentName} Delegate the task below to the ${agentName} subagent first. Do not perform its analysis yourself. After it returns, write every required artifact yourself, preserving its findings.\n\n${prompt}`,
  version: cliVersion('gemini'),
  // Gemini CLI exposes no reasoning-effort flag, so this adapter declares no
  // `efforts`: a configured effort is simply not passed through (see docs).
  command({
    prompt,
    addDirs,
    permissions,
    artifactOnly = false,
    agent = /** @type {import('./types.js').Agent} */ ({}),
  }) {
    // `yolo`, not `plan`/`auto_edit`: in headless `--prompt` mode Gemini cannot
    // interactively approve the shell tools a worktree-writing phase needs to
    // build, test, and commit. `plan` is read-only and `auto_edit` auto-approves
    // only edit tools, so either one auto-denies the first shell call and the
    // phase "completes" instantly with an empty log. `yolo` auto-approves every
    // tool — Gemini's equivalent of the claude adapter's `--permission-mode
    // auto` and agy's `--dangerously-skip-permissions`.
    //
    // `--skip-trust`: a fresh worktree is an untrusted folder, and Gemini
    // refuses to run headlessly in one (it prints a trust warning and does
    // nothing). This trusts the workspace for this one invocation only.
    //
    // stream-json, not the default `text`: text output withholds every byte
    // until the process exits, so a multi-minute phase is indistinguishable from
    // a hang. stream-json emits an event per step, which `createRenderer` turns
    // back into readable lines — same reasoning as the claude adapter above.
    //
    // `--prompt ""` still selects headless mode; Gemini documents --prompt as
    // appended to stdin, so the empty flag leaves stdin as the whole prompt.
    const canWrite = permissionLevel(permissions) === PERMISSIONS.WRITE_WORKTREE || artifactOnly;
    const args = [
      '--prompt',
      '',
      '--approval-mode',
      canWrite ? 'yolo' : 'plan',
      '--skip-trust',
      '--output-format',
      'stream-json',
    ];
    if (agent.model) args.push('--model', agent.model);
    for (const dir of addDirs) args.push('--include-directories', dir);
    return promptOverStdin('gemini', args, agent.agent ? geminiAdapter.delegatePrompt(prompt, agent.agent) : prompt);
  },
  createRenderer: () => {
    const invoked = new Set();
    const renderer = createJsonlRenderer((event) => {
      if (event.type === 'tool_use') {
        invoked.add(event.tool_name);
        if (event.tool_name === 'invoke_agent' && typeof event.parameters?.agent_name === 'string') {
          invoked.add(event.parameters.agent_name);
        }
      }
      return renderGeminiEvent(event);
    });
    return { ...renderer, agentInvoked: (agentName) => invoked.has(agentName) };
  },
};

/** @type {Adapter} */
const opencodeAdapter = {
  name: 'opencode',
  agentSupport: 'native',
  version: cliVersion('opencode'),
  // opencode picks reasoning effort through a model variant
  // (`provider/model#variant`), not a flag, so this adapter declares no
  // `efforts`; put the variant in `model` instead.
  command({ prompt, permissions, artifactOnly = false, agent = /** @type {import('./types.js').Agent} */ ({}) }) {
    // `--auto` approves every permission the agent config does not explicitly
    // deny: headless `run` has nobody to answer a prompt, so an `ask` would
    // otherwise end the turn — the same reason the claude adapter uses `auto`.
    // A read-only phase without a named agent runs opencode's built-in `plan`
    // agent, which denies file edits.
    //
    // `--format json` streams one event per part, which `createRenderer` turns
    // into readable lines; the default format is styled for a terminal.
    // `--standalone` runs a private server for this invocation so parallel
    // phases never share a background service, and `--archived` keeps the
    // session out of the user's session list.
    const canWrite = permissionLevel(permissions) === PERMISSIONS.WRITE_WORKTREE || artifactOnly;
    const args = ['run', '--format', 'json', '--auto', '--standalone', '--archived'];
    const agentName = agent.agent ?? (canWrite ? null : 'plan');
    if (agentName) args.push('--agent', agentName);
    if (agent.model) args.push('--model', agent.model);
    return promptOverStdin('opencode', args, prompt);
  },
  createRenderer: createOpencodeRenderer,
};

const adapters = {
  claude: claudeAdapter,
  codex: codexAdapter,
  agy: agyAdapter,
  gemini: geminiAdapter,
  opencode: opencodeAdapter,
};

function validateConfiguredAdapter(name, adapter) {
  if (!adapter || typeof adapter !== 'object' || Array.isArray(adapter) || typeof adapter.command !== 'function') {
    throw new Error(`Invalid adapter "${name}": expected an object with a command function.`);
  }
  if (
    adapter.efforts !== undefined &&
    (!Array.isArray(adapter.efforts) || adapter.efforts.some((effort) => typeof effort !== 'string'))
  ) {
    throw new Error(`Invalid adapter "${name}": efforts must be an array of strings.`);
  }
  if (adapter.createRenderer !== undefined && typeof adapter.createRenderer !== 'function') {
    throw new Error(`Invalid adapter "${name}": createRenderer must be a function.`);
  }
  if (adapter.agentSupport !== undefined && !['native', 'delegate', 'inline'].includes(adapter.agentSupport)) {
    throw new Error(`Invalid adapter "${name}": agentSupport must be native, delegate, or inline.`);
  }
  if (adapter.delegatePrompt !== undefined && typeof adapter.delegatePrompt !== 'function') {
    throw new Error(`Invalid adapter "${name}": delegatePrompt must be a function.`);
  }
  if (adapter.runnerCommits !== undefined && typeof adapter.runnerCommits !== 'boolean') {
    throw new Error(`Invalid adapter "${name}": runnerCommits must be a boolean.`);
  }
  if (adapter.version !== undefined && typeof adapter.version !== 'function') {
    throw new Error(`Invalid adapter "${name}": version must be a function.`);
  }
  return adapter;
}

/** @returns {Adapter} */
export function adapterFor(engine, customAdapters = {}) {
  const configuredNames = customAdapters && typeof customAdapters === 'object' ? Object.keys(customAdapters) : [];
  const hasConfiguredAdapter =
    customAdapters && typeof customAdapters === 'object' && Object.hasOwn(customAdapters, engine);
  const adapter = hasConfiguredAdapter ? validateConfiguredAdapter(engine, customAdapters[engine]) : adapters[engine];
  if (!adapter) {
    const available = [...new Set([...Object.keys(adapters), ...configuredNames])];
    throw new Error(`Unsupported engine "${engine}"; expected one of ${available.join(', ')}.`);
  }
  return adapter;
}

/** @param {Engine} agent @returns {Engine} */
export function validateAgent(agent, customAdapters = {}) {
  const adapter = adapterFor(agent.name, customAdapters);
  if (agent.effort && adapter.efforts && !adapter.efforts.includes(agent.effort)) {
    throw new Error(
      `Engine "${agent.name}" does not support effort "${agent.effort}"; expected one of ${adapter.efforts.join(', ')}.`,
    );
  }
  for (const fallback of agent.fallbacks ?? []) validateAgent(fallback, customAdapters);
  return agent;
}

/**
 * Resolve a partial phase entry against its base engine and validate the final
 * descriptor. A different engine deliberately starts clean because model and
 * effort values are vendor-specific.
 *
 * Fallbacks follow the model they back up: an entry that keeps the base's
 * engine and model inherits the base's fallbacks, while one that names another
 * engine or model drops them unless it lists its own. Each fallback is then
 * resolved against the primary the same way a phase entry is resolved against
 * the default, so `{ model: 'b' }` means "the same engine, model b".
 *
 * @param {Partial<Engine> | string | undefined} entry
 * @param {Engine} base
 * @param {Record<string, Adapter>} [customAdapters]
 * @returns {Engine}
 */
export function resolveEngine(entry, base, customAdapters = {}) {
  const override = typeof entry === 'string' ? { name: entry } : (entry ?? {});
  const sameEngine = !override.name || override.name === base.name;
  const resolved = sameEngine ? { ...base, ...override } : { ...override };
  if (!Object.hasOwn(override, 'fallbacks') && (!sameEngine || override.model !== undefined)) {
    delete resolved.fallbacks;
  }
  const support = adapterFor(resolved.name, customAdapters).agentSupport;
  if (resolved.agent && (support === 'native' || support === 'delegate')) {
    if (override.model === undefined) delete resolved.model;
    if (override.effort === undefined) delete resolved.effort;
  }
  const { fallbacks, ...primary } = resolved;
  validateAgent(/** @type {Engine} */ (primary), customAdapters);
  if (!fallbacks?.length) return /** @type {Engine} */ (primary);
  return /** @type {Engine} */ ({
    ...primary,
    fallbacks: fallbacks.map((fallback) => {
      const { fallbacks: _nested, ...flat } = typeof fallback === 'string' ? { name: fallback } : fallback;
      return resolveEngine(flat, /** @type {Engine} */ (primary), customAdapters);
    }),
  });
}

/**
 * The engines a phase may run on, in order: the primary, then each fallback.
 * Every descriptor in the chain is flat (no `fallbacks` of its own).
 *
 * @param {Engine} agent
 * @returns {Engine[]}
 */
export function engineChain(agent) {
  const { fallbacks = [], ...primary } = agent;
  return [primary, ...fallbacks];
}

/** A stable identity for one engine/model pairing, for exhaustion tracking. */
export function engineKey(agent) {
  return `${agent.name}\u0000${agent.model ?? ''}`;
}

/** Resolve an agent descriptor: per-phase override, else the default. */
/** @param {Config} config @returns {Engine} */
export function agentForPhase(config, phaseName) {
  return resolveEngine(config.engines[phaseName], config.engines.default, config.adapters);
}

/** Resolve an agent descriptor for a phase, including specialized reviewer bases. */
/** @param {Config} config @param {PhaseDescriptor} phase @returns {Engine} */
export function resolvePhaseAgent(config, phase) {
  const base = phase.reviewGroup ? { ...agentForPhase(config, phase.reviewGroup) } : config.engines.default;
  if (phase.reviewGroup) {
    delete base.agent;
    if (base.fallbacks) base.fallbacks = base.fallbacks.map(({ agent: _agent, ...fallback }) => fallback);
  }
  return resolveEngine(config.engines[phase.name], base, config.adapters);
}

/** Resolve which executable runs a phase. Retained for string-based callers. */
/** @param {Config} config */
export function engineForPhase(config, phaseName) {
  return agentForPhase(config, phaseName).name;
}

export { adapters };
