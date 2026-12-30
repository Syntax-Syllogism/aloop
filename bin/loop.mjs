#!/usr/bin/env node
import { formatNetworkStatus, formatUsageLimitStatus } from '../src/network.mjs';

import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { isMainEntrypoint } from '../src/entrypoint.mjs';
import { readPackageVersion } from '../src/version.mjs';
import { runAgentSetup, setupSummary, setupUsage } from '../src/agent-setup.mjs';
import {
  cancelRun,
  cleanRuns,
  doctor,
  getAggregateMetrics,
  getRun,
  getUsageLedger,
  init,
  inspectRun,
  listRuns,
  reconcileRuns,
  replayRun,
  resolveRunsDir,
  watchRuns,
} from '../src/operations.mjs';
import { computeRunMetrics, formatUsageTotal } from '../src/metrics.mjs';
import { QUOTA_SOURCES } from '../src/ledger.mjs';
import { formatWatchEvent } from '../src/watch-format.mjs';
import { runLoop } from '../src/pipeline.mjs';
import {
  COMMAND_MANUALS,
  listGuides,
  renderCommandManual,
  renderGuide,
  suggestHelpTopics,
} from '../src/help-topics.mjs';

/** @typedef {import('../src/types.js').OperationalOutput} OperationalOutput */
/** @typedef {import('../src/types.js').OperationalResult} OperationalResult */

const commands = new Set([
  'run',
  'list',
  'status',
  'inspect',
  'replay',
  'cancel',
  'clean',
  'reconcile',
  'doctor',
  'metrics',
  'usage',
  'init',
  'watch',
  'help',
]);

const OPTION_BLOCKS = {
  general: ['  -h, --help              Show this help', '      --version           Print the package version'],
  operational: [
    '      --json              Emit machine-readable JSON',
    '      --metrics           Include per-run metrics in list output',
    '      --older-than <n>    Clean completed runs older than n days',
    '  -y, --yes               Confirm destructive clean operations',
    '      --dry-run           Preview clean operations without changing files',
    '      --force             Clean worktrees even with uncommitted changes',
    "      --branches          Also delete each removed run's local branch once merged",
  ],
  config: ['      --config <path>     Load loop configuration from this file'],
  json: ['      --json              Emit machine-readable JSON'],
  list: [
    '      --json              Emit machine-readable JSON',
    '      --metrics           Include per-run metrics in list output',
  ],
  clean: [
    '      --json              Emit machine-readable JSON',
    '      --older-than <n>    Clean completed runs older than n days',
    '  -y, --yes               Confirm destructive clean operations',
    '      --dry-run           Preview clean operations without changing files',
    '      --force             Clean worktrees even with uncommitted changes',
    "      --branches          Also delete each removed run's local branch once merged",
  ],
  doctor: [
    '      --config <path>     Load loop configuration from this file',
    '      --json              Emit machine-readable JSON',
  ],
  reconcile: [
    '      --json              Emit machine-readable JSON',
    '  -y, --yes               Record the outcomes (default is a preview)',
    '      --dry-run           Preview even when --yes is given',
    '      --refresh           Look again at runs that already have an outcome',
    '      --abandon-after <n> Idle days before a run without a PR is abandoned (default: 14)',
  ],
  watch: [
    '      --repo <path>       Repository to watch (repeatable; default: cwd)',
    '      --interval <secs>   Poll interval, at least 1 second (default: 15)',
    '      --once              Exit after the first non-snapshot event',
    '      --timeout <duration> Exit with code 2 after an idle timeout (e.g. 10m)',
    '      --only status       Suppress phase-only and judge decision events',
    '      --format <fmt>      Output format: json (default) or compact',
    '      --initial           Emit a snapshot of existing runs',
  ],
  init: [
    '      --preset <name>     Seed init from a bundled preset (work-item, maintenance-bot)',
    '      --force             Overwrite existing scaffold files',
  ],
  usage: [
    '      --days <n>          Count only calls from the last n days',
    '      --live              Also ask engines that offer a quota command (agy)',
  ],
  help: ['  -a, --all               List commands and guides', '  -g, --guides            List guides only'],
  run: [
    '  -t, --task <text>       Inline task description',
    '  -f, --task-file <path>  Path to a task/plan/spec file',
    '  -n, --name <slug>       Explicit run identity/slug',
    '  -b, --branch <name>     Branch to build on (default: <branchPrefix><name>)',
    '      --base-branch <branch>  Base to branch from and PR against (default: baseBranch config)',
    '  -e, --engine <name>     Default engine: claude | codex | agy | gemini | opencode',
    '  -m, --model <name>      Model for the default engine (overrides config; switching engines without it uses the new engine default)',
    '      --effort <level>    Reasoning effort for the default engine (overrides config; ignored by engines without effort)',
    '      --override-engine   With --resume and --engine, replace saved agent executables',
    '      --config <path>     Load loop configuration from this file (also overrides saved config on resume)',
    '      --phases a,b,c      Override the configured phase list',
    '      --max-rounds <n>    Cap on review/repair rounds',
    '      --no-judge          Disable a configured repeated-blocker judge for this run',
    '      --no-evidence       Skip configured evidence scenarios for this run',
    '      --on-repeat <action> Judge action: stall or continue',
    '      --from <phase>      Start at this phase (with --resume, re-run it even if complete)',
    '      --preset <name|path> Activate a bundled preset or external preset directory',
    '      --resume            Skip phases already recorded complete',
    '      --note <text>       Give the resumed phase an authoritative instruction',
    '      --note-file <path>  Read the instruction from a file (--note wins)',
    '      --no-worktree       Work in the current checkout instead of a worktree',
    '      --no-tui            Force plain streaming output (TUI is on by default on a TTY)',
    '      --quiet             Print only phase transitions, status lines, and a periodic heartbeat (disables the TUI)',
    '      --no-quiet          Override quiet: true from the config',
    '      --heartbeat <min>   Heartbeat interval in minutes for quiet mode (default 10; 0 = transitions only; implies --quiet)',
    '  -y, --yes               Run unattended (no per-phase confirmation; required without a terminal)',
    '      --dry-run           Print the plan and rendered prompts, run nothing',
  ],
};

const COMMAND_HELP = {
  list: { usage: 'list', summary: 'List persisted runs', optionGroups: ['config', 'list'] },
  status: {
    usage: 'status <name>',
    summary: 'Show current phase, verdict, and metrics',
    optionGroups: ['config', 'json'],
  },
  inspect: {
    usage: 'inspect <name>',
    summary: 'Show manifest, phase evidence, and metrics',
    optionGroups: ['config', 'json'],
  },
  replay: {
    usage: 'replay <name>',
    summary: 'Verify recorded prompt inputs and show phase transitions',
    optionGroups: ['config', 'json'],
  },
  metrics: { usage: 'metrics', summary: 'Show aggregate metrics across runs', optionGroups: ['config', 'json'] },
  usage: {
    usage: 'usage [repo...]',
    summary: 'Show consumption, limit hits, and quota per engine',
    optionGroups: ['config', 'json', 'usage'],
  },
  cancel: { usage: 'cancel <name>', summary: 'Stop a run and release its lock', optionGroups: ['config', 'json'] },
  clean: {
    usage: 'clean',
    summary: 'Preview/remove completed runs older than 30 days',
    optionGroups: ['config', 'clean'],
  },
  reconcile: {
    usage: 'reconcile [names...]',
    summary: 'Record how runs ended from their pull requests',
    optionGroups: ['config', 'reconcile'],
  },
  doctor: { usage: 'doctor', summary: 'Check configuration and local tooling', optionGroups: ['doctor'] },
  watch: {
    usage: 'watch [names...]',
    summary: 'Stream run changes in NDJSON or compact format',
    optionGroups: ['config', 'watch'],
  },
  init: { usage: 'init', summary: 'Scaffold loop.config.mjs and .loop/prompts', optionGroups: ['init', 'json'] },
  agents: { usage: 'agents install', summary: setupSummary, optionGroups: [] },
  help: {
    usage: 'help [command|guide]',
    summary: 'Show full command manuals and documentation guides',
    optionGroups: ['help'],
  },
  run: { usage: 'run', summary: 'Start or resume a run (the default)', optionGroups: ['run'] },
};

function parseDuration(text) {
  const match = /^(\d+(?:\.\d+)?)(s|m|h)?$/.exec(text);
  if (!match) throw new Error('--timeout must be a duration like 90s, 10m, or 1h');
  const value = Number(match[1]);
  const multiplier = match[2] === 'h' ? 3_600_000 : match[2] === 'm' ? 60_000 : 1_000;
  const milliseconds = value * multiplier;
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) {
    throw new Error('--timeout must be a duration like 90s, 10m, or 1h');
  }
  return milliseconds;
}

export function parseLoopArgs(argv) {
  const explicitCommand = commands.has(argv[0]);
  const command = explicitCommand ? argv[0] : 'run';
  if (argv.includes('--version')) return { command, version: true };
  const commandArgv = command === 'run' && argv[0] !== 'run' ? argv : argv.slice(1);
  const { values, positionals } = parseArgs({
    args: commandArgv,
    options: {
      task: { type: 'string', short: 't' },
      'task-file': { type: 'string', short: 'f' },
      name: { type: 'string', short: 'n' },
      branch: { type: 'string', short: 'b' },
      'base-branch': { type: 'string' },
      engine: { type: 'string', short: 'e' },
      model: { type: 'string', short: 'm' },
      effort: { type: 'string' },
      'override-engine': { type: 'boolean' },
      config: { type: 'string' },
      repo: { type: 'string', multiple: true },
      interval: { type: 'string' },
      once: { type: 'boolean' },
      timeout: { type: 'string' },
      only: { type: 'string' },
      format: { type: 'string' },
      initial: { type: 'boolean' },
      phases: { type: 'string' },
      'max-rounds': { type: 'string' },
      'no-judge': { type: 'boolean' },
      'no-evidence': { type: 'boolean' },
      'on-repeat': { type: 'string' },
      from: { type: 'string' },
      resume: { type: 'boolean' },
      note: { type: 'string' },
      'note-file': { type: 'string' },
      yes: { type: 'boolean', short: 'y' },
      'no-worktree': { type: 'boolean' },
      'no-tui': { type: 'boolean' },
      quiet: { type: 'boolean' },
      'no-quiet': { type: 'boolean' },
      heartbeat: { type: 'string' },
      'dry-run': { type: 'boolean' },
      json: { type: 'boolean' },
      metrics: { type: 'boolean' },
      days: { type: 'string' },
      live: { type: 'boolean' },
      'older-than': { type: 'string' },
      'abandon-after': { type: 'string' },
      refresh: { type: 'boolean' },
      preset: { type: 'string' },
      force: { type: 'boolean' },
      branches: { type: 'boolean' },
      all: { type: 'boolean', short: 'a' },
      guides: { type: 'boolean', short: 'g' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean' },
    },
    allowPositionals: true,
    strict: true,
  });
  if (values.help) return { command, help: true, explicitCommand };
  if (command === 'help') {
    const helpTopic = positionals.join(' ');
    if (positionals.length > 1 && helpTopic !== COMMAND_HELP.agents.usage)
      throw new Error('help accepts at most one command or guide');
    if (values.all && values.guides) throw new Error('--all and --guides are mutually exclusive');
    if ((values.all || values.guides) && positionals.length)
      throw new Error('--all and --guides do not accept a topic');
    return { command, helpTopic: helpTopic || undefined, helpAll: values.all, helpGuides: values.guides };
  }
  const maxRounds = values['max-rounds'] ? Number(values['max-rounds']) : undefined;
  if (maxRounds !== undefined && (!Number.isInteger(maxRounds) || maxRounds < 1)) {
    throw new Error('--max-rounds must be a positive integer');
  }
  if (values['on-repeat'] !== undefined && !['stall', 'continue'].includes(values['on-repeat'])) {
    throw new Error('--on-repeat must be stall or continue');
  }
  const olderThanDays = values['older-than'] === undefined ? undefined : Number(values['older-than']);
  if (olderThanDays !== undefined && (!Number.isFinite(olderThanDays) || olderThanDays < 0)) {
    throw new Error('--older-than must be a non-negative number of days');
  }
  const days = values.days === undefined ? undefined : Number(values.days);
  if (days !== undefined && !(Number.isFinite(days) && days > 0)) {
    throw new Error('--days must be a positive number');
  }
  if (command !== 'usage' && (values.days !== undefined || values.live)) {
    throw new Error('--days and --live are only valid with usage');
  }
  const abandonAfterDays = values['abandon-after'] === undefined ? undefined : Number(values['abandon-after']);
  if (abandonAfterDays !== undefined && (!Number.isFinite(abandonAfterDays) || abandonAfterDays < 0)) {
    throw new Error('--abandon-after must be a non-negative number of days');
  }
  if (command !== 'reconcile' && (abandonAfterDays !== undefined || values.refresh)) {
    throw new Error('--abandon-after and --refresh are only valid with reconcile');
  }
  const heartbeatMinutes = values.heartbeat === undefined ? undefined : Number(values.heartbeat);
  if (
    heartbeatMinutes !== undefined &&
    (values.heartbeat.trim() === '' || !Number.isFinite(heartbeatMinutes) || heartbeatMinutes < 0)
  ) {
    throw new Error('--heartbeat must be a non-negative number of minutes');
  }
  if (values.quiet && values['no-quiet']) {
    throw new Error('--quiet and --no-quiet are mutually exclusive');
  }
  const watchOptionsUsed =
    values.repo !== undefined ||
    values.interval !== undefined ||
    values.once ||
    values.timeout !== undefined ||
    values.only !== undefined ||
    values.format !== undefined ||
    values.initial;
  if (command !== 'watch' && watchOptionsUsed) {
    throw new Error('--repo, --interval, --once, --timeout, --only, --format, and --initial are only valid with watch');
  }
  const intervalSeconds = values.interval === undefined ? undefined : Number(values.interval);
  if (intervalSeconds !== undefined && (!Number.isFinite(intervalSeconds) || intervalSeconds < 1)) {
    throw new Error('--interval must be a positive number of seconds');
  }
  const timeoutMs = values.timeout === undefined ? undefined : parseDuration(values.timeout);
  if (values.only !== undefined && values.only !== 'status') {
    throw new Error('--only must be status');
  }
  if (values.format !== undefined && values.format !== 'json' && values.format !== 'compact') {
    throw new Error('--format must be json or compact');
  }
  const [runName] = positionals;
  const takesNames = command === 'watch' || command === 'reconcile';
  if (
    (!takesNames && command !== 'usage' && positionals.length > 1) ||
    (['status', 'inspect', 'replay', 'cancel'].includes(command) && !runName)
  ) {
    throw new Error(`${command} requires exactly one run name`);
  }
  if (
    command !== 'run' &&
    command !== 'help' &&
    !takesNames &&
    command !== 'usage' &&
    !['status', 'inspect', 'replay', 'cancel'].includes(command) &&
    positionals.length
  ) {
    throw new Error(`${command} does not accept positional arguments`);
  }
  return {
    command,
    runName,
    runNames: takesNames ? positionals : undefined,
    repoPaths: command === 'usage' ? positionals : undefined,
    days,
    live: values.live,
    task: values.task,
    taskFile: values['task-file'],
    name: values.name,
    branch: values.branch,
    baseBranch: values['base-branch'],
    engine: values.engine,
    model: values.model,
    effort: values.effort,
    overrideEngine: values['override-engine'],
    config: values.config,
    phases: values.phases
      ? values.phases
          .split(',')
          .map((phase) => phase.trim())
          .filter(Boolean)
      : undefined,
    maxRounds,
    noJudge: values['no-judge'],
    noEvidence: values['no-evidence'],
    onRepeat: values['on-repeat'],
    from: values.from,
    resume: values.resume,
    note: values.note,
    noteFile: values['note-file'],
    yes: values.yes,
    noWorktree: values['no-worktree'],
    noTui: values['no-tui'],
    quiet: values.quiet,
    noQuiet: values['no-quiet'],
    heartbeatMinutes,
    dryRun: values['dry-run'],
    json: values.json,
    metrics: values.metrics,
    olderThanDays,
    abandonAfterDays,
    refresh: values.refresh,
    preset: values.preset,
    force: values.force,
    branches: values.branches,
    repo: values.repo,
    intervalMs: intervalSeconds === undefined ? undefined : intervalSeconds * 1000,
    once: values.once,
    timeoutMs,
    only: values.only,
    format: values.format,
    initial: values.initial,
  };
}

function renderOptions(blocks) {
  return blocks.flatMap((name) => OPTION_BLOCKS[name]);
}

export function commandUsage(command) {
  if (command === 'agents' || command === COMMAND_HELP.agents.usage) return setupUsage('aloop');
  const help = COMMAND_HELP[command];
  if (!help) throw new Error(`Unknown command: ${command}`);
  return [
    `Usage: aloop ${help.usage} [options]`,
    '',
    help.summary,
    '',
    'Options:',
    ...renderOptions(['general', ...help.optionGroups]),
    '',
    "Run 'aloop --help' for all commands.",
    "Run 'aloop help <command|guide>' for full documentation.",
  ].join('\n');
}

export function usage() {
  return [
    'Usage: aloop [command] [options]',
    '',
    'Commands:',
    ...Object.values(COMMAND_HELP).map(
      ({ usage: commandUsageText, summary }) => `  ${commandUsageText.padEnd(24)}${summary}`,
    ),
    '',
    'General options:',
    ...OPTION_BLOCKS.general,
    '',
    'Operational options:',
    ...OPTION_BLOCKS.operational,
    '',
    'Watch options:',
    ...OPTION_BLOCKS.watch,
    '',
    'Init options:',
    ...OPTION_BLOCKS.init,
    '',
    'Run options:',
    ...OPTION_BLOCKS.run,
    '',
    "Run 'aloop help <command|guide>' for full documentation.",
  ].join('\n');
}

async function runHelp(args, { output = console.log, error = console.error } = {}) {
  const guides = await listGuides();
  const guideByName = new Map(guides.map((guide) => [guide.name, guide]));
  if (args.helpTopic) {
    const topic = args.helpTopic;
    if (topic === 'help') {
      output(commandUsage('help'));
      return 0;
    }
    if (COMMAND_MANUALS[topic]) {
      output(await renderCommandManual(topic, commandUsage(topic)));
      return 0;
    }
    if (guideByName.has(topic)) {
      output(await renderGuide(topic));
      return 0;
    }
    error(`aloop help: no command or guide named '${topic}'`);
    const matches = suggestHelpTopics(topic, [...Object.keys(COMMAND_MANUALS), ...guideByName.keys()]);
    if (matches.length) error(`Closest matches: ${matches.join(', ')}`);
    error("Run 'aloop help -a' to see all commands and guides.");
    return 1;
  }

  const showCommands = !args.helpGuides;
  const showGuides = true;
  const lines = [];
  if (showCommands) {
    lines.push('Commands:');
    for (const [name, { usage: command, summary }] of Object.entries(COMMAND_HELP)) {
      const label = name === 'agents' ? command : name;
      lines.push(`  ${label.padEnd(16)}${summary}`);
    }
  }
  if (showGuides) {
    if (lines.length) lines.push('');
    lines.push('Guides:');
    for (const guide of guides) lines.push(`  ${guide.name.padEnd(16)}${guide.description}`);
  }
  output(lines.join('\n'));
  return 0;
}

function writeWatchLine(output, event, format = JSON.stringify) {
  return new Promise((resolveWrite, rejectWrite) => {
    const line = `${format(event)}\n`;
    try {
      output.write(line, (error) => (error ? rejectWrite(error) : resolveWrite()));
      if (output.write.length < 2) resolveWrite();
    } catch (error) {
      rejectWrite(error);
    }
  });
}

/**
 * @param {ReturnType<typeof parseLoopArgs>} args
 * @param {{
 *   cwd?: string,
 *   output?: {
 *     write: (line: string, callback?: (error?: Error | null) => void) => unknown,
 *     error?: (message: string) => void,
 *     on?: (event: 'error', listener: (error: NodeJS.ErrnoException) => void) => unknown,
 *     removeListener?: (event: 'error', listener: (error: NodeJS.ErrnoException) => void) => unknown,
 *   },
 *   signal?: AbortSignal,
 * }} [options]
 */
export async function watchCommand(args, { cwd = process.cwd(), output = process.stdout, signal } = {}) {
  const writeError = output.error ?? console.error;
  const swallowBrokenPipe = (error) => {
    if (error.code !== 'EPIPE') writeError(error.message);
  };
  output.on?.('error', swallowBrokenPipe);
  const controller = new AbortController();
  const watchSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const now = () => new Date();
  const timeoutMs = args.timeoutMs;
  let lastEventAt = Date.now();
  const repos = args.repo?.length ? args.repo.map((repo) => resolve(cwd, repo)) : [resolve(cwd)];
  const format =
    args.format === 'compact' ? (event) => formatWatchEvent(event, { showRepo: repos.length > 1 }) : undefined;
  const iterator = watchRuns({
    repos,
    configPath: args.config ? resolve(cwd, args.config) : undefined,
    names: args.runNames,
    intervalMs: args.intervalMs ?? 15_000,
    initial: args.initial,
    signal: watchSignal,
    warn: (message) => writeError(message),
  });
  let next = iterator.next();
  try {
    while (true) {
      let timer;
      let timeoutHandle;
      let timeoutWon = false;
      if (timeoutMs !== undefined) {
        const remaining = Math.max(0, timeoutMs - (Date.now() - lastEventAt));
        timer = new Promise((resolveTimer) => {
          timeoutHandle = setTimeout(() => {
            timeoutWon = true;
            resolveTimer(null);
          }, remaining).unref?.();
        });
      }
      const result = timeoutMs === undefined ? await next : await Promise.race([next, timer]);
      if (timeoutHandle && !timeoutWon) clearTimeout(timeoutHandle);
      if (timeoutWon) {
        controller.abort();
        await iterator.return();
        await writeWatchLine(
          output,
          { type: 'timeout', at: now().toISOString(), idleMs: Date.now() - lastEventAt },
          format,
        );
        return 2;
      }
      if (result.done) return 0;
      const event = result.value;
      if (
        args.only === 'status' &&
        (event.type === 'phase' ||
          event.type === 'decision' ||
          event.type.startsWith('evidence-') ||
          event.type.startsWith('network-'))
      ) {
        next = iterator.next();
        continue;
      }
      try {
        await writeWatchLine(output, event, format);
      } catch (error) {
        if (error.code === 'EPIPE') return 0;
        throw error;
      }
      if (event.type !== 'snapshot') {
        lastEventAt = Date.now();
        if (args.once) {
          controller.abort();
          await iterator.return();
          return 0;
        }
      }
      next = iterator.next();
    }
  } catch (error) {
    if (signal?.aborted || error.name === 'AbortError' || error.code === 'EPIPE') return 0;
    writeError(error.message);
    return 1;
  } finally {
    controller.abort();
    await iterator.return().catch(() => {});
    output.removeListener?.('error', swallowBrokenPipe);
  }
}

function formatMetric(value) {
  return value === null || value === undefined ? '?' : String(value);
}

async function metricsForRun(run) {
  try {
    const manifest = JSON.parse(await readFile(join(run.runDir, 'manifest.json'), 'utf8'));
    return computeRunMetrics(manifest);
  } catch {
    return computeRunMetrics({ phases: [] });
  }
}

/** @param {OperationalOutput} [output] */
function printList(runs, output = console, includeMetrics = false) {
  if (!runs.length) return output.log('No runs found.');
  const header = ['NAME', 'STATUS', 'PHASE', 'BRANCH', 'UPDATED', 'PR'];
  if (includeMetrics) header.push('DURATION', 'TOKENS', 'COST');
  output.log(header.join('\t'));
  for (const run of runs) {
    const row = [
      run.name,
      run.status,
      run.currentPhase ?? '-',
      run.branch ?? '-',
      run.updatedAt ?? run.startedAt ?? '-',
      run.prUrl ?? '-',
    ];
    if (includeMetrics && run.metrics) {
      row.push(
        `${run.metrics.total.durationMs}ms`,
        formatUsageTotal(run.metrics.total, 'tokens'),
        formatUsageTotal(run.metrics.total, 'cost'),
      );
    }
    output.log(row.join('\t'));
  }
}

// Judge stall reasons and review overrides; omitted when none occurred.
function formatJudgeMetrics(judge) {
  if (!judge?.repeatedBlockerStalls && !judge?.failedClosedStalls && !judge?.reviewOverrides) return null;
  return `${judge.repeatedBlockerStalls} repeated-blocker stall(s), ${judge.failedClosedStalls} failed-closed stall(s), ${judge.reviewOverrides} review override(s)`;
}

/** @param {OperationalOutput} [output] */
function printMetricsLines(metrics, output = console) {
  output.log(`duration : ${metrics.total.durationMs}ms`);
  output.log(`tokens   : ${formatUsageTotal(metrics.total, 'tokens')}`);
  output.log(`cost     : ${formatUsageTotal(metrics.total, 'cost')}`);
  output.log(`catch    : ${formatMetric(metrics.reviewer.catchRate)}`);
  const judge = formatJudgeMetrics(metrics.judge);
  if (judge) output.log(`stalls   : ${judge}`);
}

/** @param {OperationalOutput} [output] */
function printStatus(run, output = console, metrics = null) {
  output.log(`run      : ${run.name}`);
  output.log(`status   : ${run.status}`);
  output.log(`phase    : ${run.currentPhase ?? '-'}`);
  output.log(`started  : ${run.phaseStartedAt ?? '-'}`);
  output.log(`verdict  : ${run.verdict ?? '-'}`);
  output.log(`gate     : ${run.gateStatus ?? '-'}`);
  if (run.failureCause) output.log(`cause    : ${run.failureCause}`);
  if (run.network) output.log(`network : ${formatNetworkStatus(run.network)}`);
  if (run.usageLimit) output.log(`usage    : ${formatUsageLimitStatus(run.usageLimit)}`);
  if (run.evidence) {
    output.log(`evidence : ${run.evidence.outcome}${run.evidence.reason ? ` (${run.evidence.reason})` : ''}`);
    if (run.evidence.outcome === 'none-selected') output.log(`           ${run.evidence.plan.reason}`);
    for (const receipt of run.evidence.receipts) {
      const details = receipt.problems.length ? ` (${receipt.problems.join('; ')})` : '';
      output.log(`           ${receipt.scenario}: ${receipt.outcome}${details}`);
    }
    for (const { name, reason } of run.evidence.plan?.skipped ?? []) {
      output.log(`           ${name}: skipped (${reason})`);
    }
  }
  if (run.judge) {
    const outcome = run.judge.failure
      ? `failed: ${run.judge.failure}`
      : run.judge.skipped
        ? `skipped (${run.judge.skipped})`
        : run.judge.repeated
          ? `repeated${run.judge.action ? ` (${run.judge.action})` : ''}`
          : 'not repeated';
    output.log(`judge    : round ${run.judge.round ?? '-'} ${outcome}`);
    if (run.judge.matchSummary) output.log(`matches  : ${run.judge.matchSummary}`);
  }
  output.log(`branch   : ${run.branch ?? '-'}`);
  output.log(`updated  : ${run.updatedAt ?? run.startedAt ?? '-'}`);
  output.log(`PR       : ${run.prUrl ?? '-'}`);
  if (run.outcome) output.log(`outcome  : ${run.outcome.state} (${run.outcome.reason})`);
  if (metrics) printMetricsLines(metrics, output);
}

/** @param {OperationalOutput} [output] */
function printAggregate(metrics, output = console) {
  output.log(`runs        : ${metrics.runs}`);
  output.log(`duration    : ${metrics.total.durationMs}ms`);
  output.log(`tokens      : ${formatUsageTotal(metrics.total, 'tokens')}`);
  output.log(`cost        : ${formatUsageTotal(metrics.total, 'cost')}`);
  output.log(`convergence : ${formatMetric(metrics.convergence.convergenceRate)}`);
  output.log(`catch       : ${formatMetric(metrics.reviewer.catchRate)}`);
  const judge = formatJudgeMetrics(metrics.judge);
  if (judge) output.log(`stalls      : ${judge}`);
}

function formatQuota(row, now) {
  if (!row.quota && row.liveUnavailable) return 'live reading unavailable';
  if (!row.quota) return QUOTA_SOURCES[row.engine] ?? 'not exposed by this engine';
  const windows = row.quota.windows.map(({ name, usedPercent, resetsAt }) => {
    if (resetsAt && Date.parse(resetsAt) <= now) return `${name} has reset since this reading`;
    return `${name} ${usedPercent}% used${resetsAt ? `, resets ${resetsAt}` : ''}`;
  });
  return `${windows.join('; ')} (as of ${row.quota.asOf ?? '?'}, from ${row.quota.source})`;
}

/** @param {OperationalOutput} [output] */
function printUsage(ledger, output = console, now = Date.now()) {
  if (!ledger.engines.length) return output.log('No engine calls found.');
  for (const row of ledger.engines) {
    const total = {
      tokens: row.tokensReported === row.calls ? row.tokens : null,
      cost: row.calls && row.costReported === row.calls ? Number(row.cost.toFixed(4)) : null,
      reportedTokens: row.tokens,
      reportedCost: row.cost,
      usageCoverage: {
        applicableEntries: row.calls,
        tokensReported: row.tokensReported,
        costReported: row.costReported,
      },
    };
    output.log(row.engine);
    output.log(`  calls  : ${row.calls}`);
    output.log(`  tokens : ${formatUsageTotal(total, 'tokens')}`);
    output.log(`  cost   : ${formatUsageTotal(total, 'cost')}`);
    const last = row.limitHits.at(-1);
    output.log(
      `  limits : ${
        last
          ? `${row.limitHits.length} hit(s); last ${last.at} in ${last.repo ? `${last.repo}/` : ''}${last.run} (${last.phase})${last.resetsAt ? `, resets ${last.resetsAt}` : ''}`
          : 'none recorded'
      }`,
    );
    output.log(`  quota  : ${formatQuota(row, now)}`);
  }
  output.log('Cost is the figure each engine computes itself, not a subscription bill.');
}

/** @param {OperationalOutput} [output] */
function printReconcile(result, output = console) {
  const active = result.runs.filter((run) => run.skipped === 'active').length;
  const known = result.runs.filter((run) => run.skipped === 'reconciled').length;
  const rows = result.runs.filter((run) => !run.skipped);
  if (rows.length) output.log(['NAME', 'STATUS', 'OUTCOME', 'MATCH', 'DETAIL'].join('\t'));
  for (const run of rows) {
    const { outcome } = run;
    const missing = outcome?.match?.commits.missing.length;
    let detail = run.detail ?? outcome?.pr?.url ?? outcome?.reason ?? '-';
    if (missing) detail += ` (${missing} of the run's commits are not in it)`;
    if (run.clears) detail += ` (${run.applied ? 'cleared' : 'clears'} the recorded ${run.clears} outcome)`;
    if (run.error) detail = `error: ${run.error}`;
    output.log([run.name, run.status, outcome?.state ?? '-', outcome?.match?.by ?? '-', detail].join('\t'));
  }

  const open = rows.flatMap((run) =>
    (run.outcome?.findings?.items ?? []).map((finding) => ({ name: run.name, ...finding })),
  );
  if (open.length) {
    output.log('\nFindings still open when a merged run stopped (none can be confirmed fixed mechanically):');
    for (const finding of open) {
      const where = finding.file ? `${finding.file}${finding.line ? `:${finding.line}` : ''}` : '(no file)';
      const issue = finding.issue.replace(/\s+/g, ' ').slice(0, 160);
      output.log(`  ${finding.name}  ${finding.status.toUpperCase()}  ${where}  ${issue}`);
      output.log(`      ${finding.reason}`);
    }
  }

  const marked = rows.filter((run) => run.outcome);
  const count = (state) => marked.filter((run) => run.outcome.state === state).length;
  output.log(
    `\n${count('merged')} merged, ${count('closed')} closed, ${count('abandoned')} abandoned, ` +
      `${rows.length - marked.length} unresolved, ${known} already recorded, ${active} active.`,
  );
  const stale = rows.filter((run) => run.clears);
  if (result.dryRun && (marked.length || stale.length)) {
    const clears = stale.length ? ` and clear ${stale.length}` : '';
    output.log(`Preview only: rerun with --yes to record ${marked.length} outcome(s)${clears}.`);
  } else if (!result.dryRun) {
    const cleared = stale.filter((run) => run.applied).length;
    const clears = cleared ? ` Cleared ${cleared}.` : '';
    output.log(`Recorded ${marked.filter((run) => run.applied).length} outcome(s).${clears}`);
  }
}

/** @param {OperationalOutput} [output] */
function printReplay(result, output = console) {
  output.log(`run      : ${result.name}`);
  output.log(`base SHA : ${result.baseSha.value ?? '-'} (${result.baseSha.available ? 'available' : 'unavailable'})`);
  output.log(`worktree : ${result.worktree.path ?? '-'} (${result.worktree.available ? 'available' : 'unavailable'})`);
  for (const entry of result.timeline) {
    const prompt = entry.prompt ? ` prompt=${entry.prompt.status}` : '';
    output.log(`${entry.phase}  ${entry.status}  ${entry.inputSha ?? '-'} → ${entry.outputSha ?? '-'}${prompt}`);
  }
  for (const divergence of result.divergences) output.log(`! ${divergence.message}`);
}

/** @param {OperationalOutput} [output] */
function printInspect(run, output = console, metrics = null) {
  printStatus(run, output, metrics);
  output.log(`run dir  : ${run.runDir}`);
  const settings = Object.entries(run.agentSettings ?? {});
  if (settings.length) {
    const width = Math.max(...settings.map(([phaseName]) => phaseName.length));
    settings.forEach(([phaseName, agent], index) => {
      const details = `${agent.name}${agent.agent ? ` agent: ${agent.agent}` : ''}${agent.model ? ` model=${agent.model}` : ''}${agent.effort ? ` effort=${agent.effort}` : ''}`;
      output.log(`${index === 0 ? 'engines  :' : '          '} ${phaseName.padEnd(width)}  ${details}`);
    });
  }
  for (const phase of run.phases) {
    output.log(`\n[${phase.phase}] ${phase.status}`);
    for (const field of [
      'inputSha',
      'outputSha',
      'promptHash',
      'configHash',
      'engine',
      'agentStatus',
      'agentSource',
      'verdict',
      'gateReceipts',
      'evidence',
      'matchSummary',
      'decision',
      'failure',
      'artifacts',
    ]) {
      if (phase[field] !== undefined && phase[field] !== null) output.log(`${field} : ${JSON.stringify(phase[field])}`);
    }
  }
}

/**
 * @param {object} args
 * @param {{cwd?: string, output?: OperationalOutput}} [options]
 * @returns {Promise<OperationalResult>}
 */
export async function runOperationalCommand(args, { cwd = process.cwd(), output = console } = {}) {
  const options = { cwd, configPath: args.config };
  if (args.command === 'list') {
    const result = await listRuns(options);
    if (args.metrics) {
      for (const run of result) Object.assign(run, { metrics: await metricsForRun(run) });
    }
    if (args.json) output.log(JSON.stringify(result, null, 2));
    else printList(result, output, args.metrics);
    return result;
  }
  if (args.command === 'status') {
    const run = await getRun(args.runName, options);
    const metrics = computeRunMetrics(run.manifest);
    const result = { ...run.summary, metrics };
    if (args.json) output.log(JSON.stringify(result, null, 2));
    else printStatus(run.summary, output, metrics);
    return result;
  }
  if (args.command === 'inspect') {
    const result = await inspectRun(args.runName, options);
    const metrics = computeRunMetrics(result.manifest ?? { phases: result.phases });
    if (args.json) output.log(JSON.stringify({ ...result, metrics }, null, 2));
    else printInspect(result, output, metrics);
    return result;
  }
  if (args.command === 'replay') {
    const result = await replayRun(args.runName, options);
    if (args.json) output.log(JSON.stringify(result, null, 2));
    else printReplay(result, output);
    return result;
  }
  if (args.command === 'metrics') {
    const { runsDir } = await resolveRunsDir(cwd, args.config);
    const result = await getAggregateMetrics(runsDir);
    if (args.json) output.log(JSON.stringify(result, null, 2));
    else printAggregate(result, output);
    return result;
  }
  if (args.command === 'usage') {
    const paths = args.repoPaths?.length ? args.repoPaths : ['.'];
    const runsDirs = [];
    for (const path of paths) {
      const { repoRoot, runsDir } = await resolveRunsDir(resolve(cwd, path), args.config);
      runsDirs.push({ runsDir, ...(paths.length > 1 ? { repo: basename(repoRoot) } : {}) });
    }
    const since = args.days === undefined ? undefined : Date.now() - args.days * 86_400_000;
    const result = await getUsageLedger(runsDirs, { since, live: args.live });
    if (args.json) output.log(JSON.stringify(result, null, 2));
    else printUsage(result, output);
    return result;
  }
  if (args.command === 'cancel') {
    const result = await cancelRun(args.runName, options);
    if (args.json) output.log(JSON.stringify(result, null, 2));
    else printStatus(result, output);
    return result;
  }
  if (args.command === 'clean') {
    const result = await cleanRuns({
      ...options,
      olderThanDays: args.olderThanDays ?? 30,
      dryRun: args.dryRun,
      yes: args.yes,
      force: args.force,
      branches: args.branches,
      onWarning: (message) => output.error?.(message),
    });
    if (args.json) output.log(JSON.stringify(result, null, 2));
    else if (result.dryRun) {
      output.log(`Would remove ${result.candidates.length} run(s).`);
      for (const run of result.candidates)
        output.log(`  ${run.name} (${run.updatedAt ?? run.startedAt ?? 'unknown date'})`);
      if (!args.dryRun && result.candidates.length) output.log('Preview only: rerun with --yes to remove these runs.');
    } else {
      output.log(`Removed ${result.removed.length} run(s).`);
      for (const detail of result.details) {
        const notes = [];
        if (detail.worktree === 'retained') notes.push('run retained because another run uses its worktree');
        if (detail.worktree === 'skipped (locked)') notes.push('skipped because the run is locked');
        if (detail.worktree === 'skipped (changed)') notes.push('skipped because the run changed after listing');
        if (detail.worktree === 'missing') notes.push('worktree already gone');
        if (detail.worktree === 'unregistered-dir') notes.push('unregistered directory kept');
        if (detail.branch === 'deleted') notes.push('branch deleted');
        if (detail.branch === 'kept-missing') notes.push('local branch already gone');
        if (detail.branch === 'kept-checked-out') notes.push('checked-out branch kept');
        output.log(`  ${detail.name}${notes.length ? ` (${notes.join(', ')})` : ''}`);
      }
      const removed = new Set(result.removed);
      const runErrors = result.errors.filter(({ name }) => !removed.has(name));
      const branchErrors = result.errors.filter(({ name }) => removed.has(name));
      if (runErrors.length) {
        output.log(`Failed ${runErrors.length} run(s):`);
        for (const error of runErrors) output.log(`  ${error.name}: ${error.error}`);
      }
      if (branchErrors.length) {
        output.log(`Branch cleanup failed for ${branchErrors.length} removed run(s):`);
        for (const error of branchErrors) output.log(`  ${error.name}: ${error.error}`);
      }
      const unmerged = result.details.filter((detail) => detail.branch === 'kept-unmerged');
      if (unmerged.length) {
        output.log(`Kept ${unmerged.length} branch(es) without merge confirmation:`);
        for (const detail of unmerged) output.log(`  ${detail.name}`);
      }
    }
    return result;
  }
  if (args.command === 'reconcile') {
    const result = await reconcileRuns({
      ...options,
      names: args.runNames,
      apply: Boolean(args.yes && !args.dryRun),
      refresh: args.refresh,
      abandonAfterDays: args.abandonAfterDays,
    });
    if (args.json) output.log(JSON.stringify(result, null, 2));
    else printReconcile(result, output);
    return result;
  }
  if (args.command === 'doctor') {
    const result = await doctor(options);
    if (args.json) output.log(JSON.stringify(result, null, 2));
    else {
      for (const check of result.checks) {
        output.log(`${check.warn ? '⚠' : check.ok ? '✓' : '✗'} ${check.name}: ${check.detail}`);
        if (check.hint) output.log(`  → ${check.hint}${check.docs ? ` (${check.docs})` : ''}`);
      }
      const warnings = result.checks.filter((check) => check.warn).length;
      output.log(result.ok ? `Doctor: OK${warnings ? ` (${warnings} warnings)` : ''}` : 'Doctor: problems found');
    }
    return result;
  }
  if (args.command === 'init') {
    const result = await init({ cwd, preset: args.preset, force: args.force });
    if (args.json) output.log(JSON.stringify(result, null, 2));
    else {
      for (const file of result.created) output.log(`  create  ${file}`);
      for (const file of result.skipped) output.log(`  skip    ${file} (exists)`);
      output.log(result.preset ? `Initialized aloop with preset "${result.preset}".` : 'Initialized aloop.');
    }
    return result;
  }
  throw new Error(`Unknown command: ${args.command}`);
}

async function main(argv) {
  if (argv[0] === 'agents') {
    process.exitCode = await runAgentSetup('aloop', argv.slice(1));
    return;
  }
  try {
    const args = parseLoopArgs(argv);
    if (args.help) {
      console.log(args.explicitCommand ? commandUsage(args.command) : usage());
    } else if (args.version) {
      console.log(`aloop ${await readPackageVersion()}`);
    } else if (args.command === 'help') {
      process.exitCode = await runHelp(args);
    } else if (args.command === 'run') {
      await runLoop({ args });
    } else if (args.command === 'watch') {
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      try {
        process.exitCode = await watchCommand(args, {
          cwd: process.cwd(),
          output: process.stdout,
          signal: controller.signal,
        });
      } finally {
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
      }
    } else {
      const result = await runOperationalCommand(args);
      if (args.command === 'doctor' && !(/** @type {any} */ (result).ok)) process.exitCode = 1;
      if (args.command === 'clean' && /** @type {any} */ (result).errors?.length) process.exitCode = 1;
      if (args.command === 'reconcile' && /** @type {any} */ (result).runs.some((run) => run.error)) {
        process.exitCode = 1;
      }
    }
  } catch (error) {
    console.error(error.message);
    if (!error.command) console.error(usage());
    process.exitCode = 1;
  }
}

if (isMainEntrypoint(import.meta.url)) await main(process.argv.slice(2));
