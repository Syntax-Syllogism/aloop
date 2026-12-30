/** @typedef {import('./types.js').Config} Config */
/** @typedef {import('./types.js').Engine} Engine */
/** @typedef {import('./types.js').PhaseDescriptor} PhaseDescriptor */

import { access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, resolve, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import { normalizeDecisionHookConfig } from './decision-hook.mjs';
import { PERMISSIONS, resolveEngine } from './adapters.mjs';
import { normalizeHermeticConfig, resolvePhaseHermetic } from './hermetic.mjs';
import { normalizeReviewRouting } from './review-routing.mjs';

// Monotonic counter that makes every config import URL unique. `Date.now()`
// alone has millisecond granularity, so two loadConfig calls of the same file
// within one millisecond (routine on fast CI runners) would otherwise reuse the
// cached module and miss a rewritten config on disk.
let configImportCounter = 0;

const defaults = {
  baseBranch: 'master',
  branchPrefix: 'feat/',
  // Null means "detect", which prefers `origin`. Set this explicitly in any
  // repo with several remotes — pushing a feature branch to the wrong one is
  // not something the run can undo for you.
  remote: null,
  adapters: {},
  decisionHook: null,
  judge: null,
  judges: {},
  engines: { default: { name: 'claude' } },
  phases: ['implement', 'docs', 'gate', 'review', 'address', 'pr-description', 'publish'],
  reviewRoles: [],
  reviewRouting: null,
  publish: { backend: 'github', draft: true },
  gate: [],
  evidence: null,
  // Commands run once in a newly created worktree before the first phase.
  // An empty list keeps the generic runner package-manager agnostic.
  setup: [],
  // Shell used to run user-authored setup/gate command *strings*. `null` means
  // "auto": `sh` on POSIX, PowerShell 7+ (falling back to Windows PowerShell)
  // on Windows. Structured `{ argv }` commands never consult this at all.
  shell: null,
  maxRounds: 3,
  // Per-command budget. An implement phase on a real work item routinely
  // runs past half an hour; a cap that tight kills healthy runs mid-edit.
  timeoutMs: 60 * 60 * 1000,
  // Optional run-level ceilings. Unknown usage is retained as unknown by the
  // metrics layer and is never silently treated as zero by budget checks.
  budget: {},
  worktrees: true,
  worktreeRoot: null,
  promptDir: '.loop/prompts',
  preset: null,
  runsDir: '.loop/runs',
  // Display-only. Quiet suppresses raw engine/gate/setup streams on the
  // terminal (logs are unaffected) and prints a heartbeat instead.
  quiet: false,
  heartbeatMinutes: 10,
  // Container execution is opt-in per phase. These are inherited defaults,
  // not an instruction to run every phase in a container.
  hermetic: {
    runtime: 'docker',
    image: null,
    network: [],
    env: [],
    secrets: [],
  },
};

/**
 * Built-in phase descriptors.
 *
 * A verdict owns its repair transition explicitly. The string phase list stays
 * supported as a shorthand, but adjacency no longer creates a transition.
 */
const builtinPhases = {
  implement: {
    kind: 'agent',
    prompt: 'implement',
    inputs: ['task'],
    outputs: ['commit'],
    postconditions: ['clean-tree', 'head-advanced'],
    permissions: [PERMISSIONS.WRITE_WORKTREE],
    retry: { maxAttempts: 1 },
  },
  gate: {
    kind: 'gate',
    inputs: ['worktree'],
    outputs: ['gate-result'],
    postconditions: ['gate-passes'],
    permissions: [PERMISSIONS.READ_ONLY],
    retry: { maxAttempts: 1 },
  },
  review: {
    kind: 'agent',
    prompt: 'review',
    verdict: true,
    role: 'verdict',
    inputs: ['commit', 'gate-result'],
    outputs: ['verdict'],
    postconditions: ['verdict-recorded'],
    permissions: [PERMISSIONS.READ_ONLY],
    retry: { maxAttempts: 1 },
    repair: ['address', { name: 'gate', recheck: true }],
  },
  address: {
    kind: 'agent',
    prompt: 'address',
    role: 'repair',
    inputs: ['verdict'],
    outputs: ['commit', 'rebuttal'],
    postconditions: ['clean-tree', 'head-advanced-or-rebuttal'],
    permissions: [PERMISSIONS.WRITE_WORKTREE],
    retry: { maxAttempts: 1 },
  },
  docs: {
    kind: 'agent',
    prompt: 'docs',
    optional: true,
    inputs: ['commit'],
    outputs: ['commit'],
    permissions: [PERMISSIONS.WRITE_WORKTREE],
    retry: { maxAttempts: 1 },
  },
  evidence: {
    kind: 'evidence',
    role: 'evidence',
    prompt: 'evidence',
    optional: true,
    requiresCleanTree: true,
    inputs: ['commit', 'verdict'],
    outputs: ['evidence-receipt', 'evidence-commit'],
    postconditions: ['clean-tree', 'evidence-scoped'],
    permissions: [PERMISSIONS.WRITE_WORKTREE],
    retry: { maxAttempts: 1 },
  },
  // The description agent may only author the run-dir PR description. The
  // driver owns all remote mutations in the following publish phase.
  'pr-description': {
    kind: 'agent',
    prompt: 'pr-description',
    requiresCleanTree: true,
    inputs: ['commit'],
    outputs: ['pull-request-description'],
    postconditions: ['clean-tree', 'head-unchanged', 'pr-description-valid'],
    permissions: [PERMISSIONS.READ_ONLY],
    retry: { maxAttempts: 1 },
  },
  publish: {
    kind: 'publish',
    requiresCleanTree: true,
    inputs: ['pull-request-description'],
    outputs: ['pull-request'],
    postconditions: ['remote-matches', 'pull-request-verified'],
    permissions: [PERMISSIONS.PUBLISH],
    retry: { maxAttempts: 1 },
  },
};

const specializedReviewPrompts = {
  security: 'review-security',
  'api-compat': 'review-api',
  'test-quality': 'review-tests',
};

async function exists(path) {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

const PLATFORM_COMMAND_KEYS = ['posix', 'windows', 'pwsh', 'cmd'];

/**
 * Normalize one `gate`/`setup`/`phase.commands` entry to its execution shape.
 *
 * Three authored forms are accepted: a legacy shell string (runs through the
 * configured/native shell, unchanged for POSIX callers); `{ argv }` (runs
 * directly, no shell, portable by construction); and a per-platform object
 * (`{ posix, windows, pwsh, cmd }`) that picks the variant for `platform`.
 * Resolution happens here, at config-load time, so a config missing the
 * variant needed on this host fails fast with a phase/index-named error
 * instead of stalling mid-run.
 *
 * @typedef {import('./types.js').NormalizedCommand} NormalizedCommand
 *
 * @param {*} entry
 * @param {{ label?: string, index?: number, platform?: NodeJS.Platform }} [options]
 * @returns {NormalizedCommand}
 */
export function normalizeCommandEntry(entry, { label, index, platform = process.platform } = {}) {
  const where = index === undefined ? label : `${label}[${index}]`;
  if (typeof entry === 'string') {
    if (!entry.trim()) throw new Error(`${where} must be a non-empty command string.`);
    return { kind: 'shell', shellString: entry, display: entry };
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`${where} must be a command string, { argv: [...] }, or a per-platform command object.`);
  }
  if (entry.argv !== undefined) {
    if (
      !Array.isArray(entry.argv) ||
      entry.argv.length === 0 ||
      entry.argv.some((part) => typeof part !== 'string' || !part)
    ) {
      throw new Error(`${where}.argv must be a non-empty array of non-empty strings.`);
    }
    return { kind: 'argv', argv: entry.argv, display: entry.argv.join(' ') };
  }
  const present = PLATFORM_COMMAND_KEYS.filter((key) => entry[key] !== undefined);
  if (present.length === 0) {
    throw new Error(`${where} must define \`argv\` or at least one of ${PLATFORM_COMMAND_KEYS.join(', ')}.`);
  }
  for (const key of present) {
    if (typeof entry[key] !== 'string' || !entry[key].trim()) {
      throw new Error(`${where}.${key} must be a non-empty command string.`);
    }
  }
  const isWindows = platform === 'win32';
  const selectedKey = isWindows
    ? entry.windows !== undefined
      ? 'windows'
      : entry.pwsh !== undefined
        ? 'pwsh'
        : entry.cmd !== undefined
          ? 'cmd'
          : undefined
    : entry.posix !== undefined
      ? 'posix'
      : undefined;
  const selected = selectedKey ? entry[selectedKey] : undefined;
  if (selected === undefined) {
    const need = isWindows ? '`windows` (or `pwsh`/`cmd`)' : '`posix`';
    throw new Error(
      `${where} has no ${need} variant for this platform (only ${present.join(', ')} defined). ` +
        'Add the missing variant, or use { argv: [...] } for a command that runs unchanged on every platform.',
    );
  }
  // `pwsh`/`cmd` are narrower than the generic `windows` key: they name a
  // specific shell dialect, so the resolved shell must match the key chosen
  // here rather than being re-auto-detected at invocation time.
  const shellHint =
    selectedKey === 'pwsh' || selectedKey === 'cmd' ? { shellHint: /** @type {'pwsh' | 'cmd'} */ (selectedKey) } : {};
  return { kind: 'shell', shellString: selected, display: selected, ...shellHint };
}

/**
 * @param {unknown} list
 * @param {{ label?: string, platform?: NodeJS.Platform }} [options]
 * @returns {NormalizedCommand[]}
 */
export function normalizeCommandList(list, { label, platform } = {}) {
  if (!Array.isArray(list)) throw new Error(`\`${label}\` must be an array of commands.`);
  return list.map((entry, index) => normalizeCommandEntry(entry, { label, index, platform }));
}

export function formatCommands(commands, label) {
  return normalizeCommandList(commands, { label })
    .map(({ display }) => display)
    .join(' && ');
}

function validateMaxRounds(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer.`);
  }
}

function objectMap(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  return value;
}

export function normalizeEvidenceConfig(value, defaultTimeoutMs) {
  if (value == null) return null;
  const { dir = null, resources = {}, timeoutMs = defaultTimeoutMs, scenarios = {} } = objectMap(value, 'evidence');
  const parts = typeof dir === 'string' ? dir.split(/[\\/]/).filter((part) => part && part !== '.') : [];
  if (
    dir !== null &&
    (typeof dir !== 'string' ||
      !dir.trim() ||
      !parts.length ||
      dir.startsWith('/') ||
      win32.parse(dir).root ||
      parts.some(
        (part) =>
          part === '..' ||
          /^\.git[. ]*$/i.test(part) ||
          /[:\0]/.test(part) ||
          (process.platform === 'win32' && /[. ]$/.test(part)),
      ))
  ) {
    throw new Error('evidence.dir must be null or a repo-relative directory without ".." or Git metadata.');
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647) {
    throw new Error('evidence.timeoutMs must be an integer from 0 (disabled) to 2147483647.');
  }
  const resourceKeys = new Set(['SCENARIO', 'OUT']);
  for (const [key, resource] of Object.entries(objectMap(resources, 'evidence.resources'))) {
    const upper = key.toUpperCase();
    if (
      !key ||
      /[=\0]/.test(key) ||
      resourceKeys.has(upper) ||
      typeof resource !== 'string' ||
      resource.includes('\0')
    ) {
      throw new Error(
        `Invalid evidence.resources.${key}; use a unique, unreserved environment name and a string value.`,
      );
    }
    resourceKeys.add(upper);
  }
  return {
    dir: dir === null ? null : parts.join('/'),
    resources,
    timeoutMs,
    scenarios: Object.fromEntries(
      Object.entries(objectMap(scenarios, 'evidence.scenarios')).map(([name, entry]) => {
        if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error(`Invalid evidence scenario name "${name}".`);
        const label = `evidence.scenarios.${name}`;
        const { description, command } = objectMap(entry, label);
        if (typeof description !== 'string' || !description.trim()) {
          throw new Error(`${label}.description must be a non-empty string.`);
        }
        return [name, { description, command: normalizeCommandEntry(command, { label: `${label}.command` }) }];
      }),
    ),
  };
}

function toPhase(entry, index) {
  if (typeof entry === 'string') {
    const builtin = builtinPhases[entry];
    if (!builtin) throw new Error(`Unknown phase "${entry}"; define it as an object to add a custom phase.`);
    entry = { name: entry };
  }
  if (!entry?.name) throw new Error(`Phase at position ${index} is missing a name.`);
  const builtin = builtinPhases[entry.name] ?? {};
  const phase = { optional: false, ...builtin, ...entry };
  // Only an explicit boolean true permits skipping a custom phase. This keeps
  // configuration typos such as `optional: 'false'` required by default.
  phase.optional = phase.optional === true;
  if (!['agent', 'gate', 'evidence', 'publish'].includes(phase.kind)) {
    throw new Error(`Phase "${phase.name}" needs kind "agent", "gate", "evidence", or "publish".`);
  }
  if (phase.kind === 'evidence') phase.prompt ??= 'evidence';
  if (phase.kind === 'agent') phase.prompt ??= phase.name;
  for (const field of ['inputs', 'outputs', 'postconditions', 'permissions']) {
    if (phase[field] === undefined) phase[field] = [];
    if (!Array.isArray(phase[field]) || phase[field].some((value) => typeof value !== 'string')) {
      throw new Error(`Phase "${phase.name}" has invalid ${field}; expected an array of strings.`);
    }
  }
  if (phase.permissions.some((permission) => !Object.values(PERMISSIONS).includes(permission))) {
    throw new Error(
      `Phase "${phase.name}" has invalid permissions; expected ${Object.values(PERMISSIONS).join(', ')}.`,
    );
  }
  if (phase.permissions.length === 0) {
    phase.permissions = [phase.kind === 'publish' ? PERMISSIONS.PUBLISH : PERMISSIONS.READ_ONLY];
  }
  if (phase.retry === undefined) phase.retry = { maxAttempts: 1 };
  if (!phase.retry || typeof phase.retry !== 'object' || Array.isArray(phase.retry)) {
    throw new Error(`Phase "${phase.name}" has an invalid retry descriptor.`);
  }
  phase.retry = { maxAttempts: 1, ...phase.retry };
  if (!Number.isInteger(phase.retry.maxAttempts) || phase.retry.maxAttempts < 1) {
    throw new Error(`Phase "${phase.name}" has an invalid retry.maxAttempts; expected a positive integer.`);
  }
  for (const [field, value] of [
    ['maxRounds', phase.maxRounds],
    ['retry.maxRounds', phase.retry.maxRounds],
  ]) {
    if (value !== undefined) validateMaxRounds(value, `Phase "${phase.name}" ${field}`);
  }
  return phase;
}

/**
 * Normalize phase descriptors and their explicit repair transitions.
 *
 * Legacy lists such as `[gate, review, address]` continue to work because the
 * built-in review descriptor names `address` and the gate recheck explicitly.
 * A custom verdict phase must declare its own `repair` list; merely placing a
 * repair phase after it no longer changes control flow.
 */
/**
 * @param {any[]} entries
 * @param {{ maxRounds: number, availablePhases?: any[] }} options
 * @returns {PhaseDescriptor[]}
 */
export function normalizePhases(entries, { maxRounds, availablePhases }) {
  const list = entries.map(toPhase);
  const phaseIndexes = new Map();
  list.forEach((phase, index) => {
    if (!phaseIndexes.has(phase.name)) phaseIndexes.set(phase.name, index);
  });
  const availableByName = new Map();
  for (const entry of availablePhases ?? []) {
    const name = typeof entry === 'string' ? entry : entry?.name;
    if (typeof name === 'string' && name && !availableByName.has(name)) {
      availableByName.set(name, entry);
    }
  }
  const consumedRepairs = new Set();

  function resolveRepair(reference, parentName, index, { allowMissing = false } = {}) {
    const referenceName = typeof reference === 'string' ? reference : reference?.name;
    const sourceIndex = referenceName ? phaseIndexes.get(referenceName) : undefined;
    if (sourceIndex === undefined && allowMissing) return null;
    const available = sourceIndex === undefined && referenceName ? availableByName.get(referenceName) : undefined;
    const builtin =
      referenceName && Object.hasOwn(builtinPhases, referenceName) ? builtinPhases[referenceName] : undefined;
    if (
      sourceIndex === undefined &&
      reference?.recheck === true &&
      (available !== undefined ||
        (availablePhases !== undefined && (builtin?.kind === 'gate' || reference?.kind === 'gate')))
    ) {
      return null;
    }
    const availableEntry = available && typeof available === 'object' ? available : undefined;
    const availableKind = availableEntry ? (availableEntry.kind ?? builtin?.kind) : undefined;
    const availableRepair =
      availableEntry && !reference?.recheck && (availableKind === 'agent' || availableKind === 'gate')
        ? availableEntry
        : undefined;
    const source = sourceIndex === undefined ? (availableRepair ?? builtin ?? null) : list[sourceIndex];
    if (sourceIndex === undefined && !source && typeof reference === 'string') {
      throw new Error(`Phase "${parentName}" references unknown repair phase "${referenceName}".`);
    }
    const descriptor =
      typeof reference === 'string'
        ? { name: referenceName, ...source }
        : { name: referenceName, ...source, ...reference };
    const repair = toPhase(descriptor, index);
    if (repair.kind === 'evidence') {
      throw new Error(`Evidence phase "${repair.name}" must run after the review and repair loop.`);
    }
    if (sourceIndex !== undefined && list[sourceIndex].role === 'repair') consumedRepairs.add(sourceIndex);
    if (repair.verdict) {
      throw new Error(`Phase "${parentName}" cannot repair verdict phase "${repair.name}".`);
    }
    return repair;
  }

  for (let index = 0; index < list.length; index += 1) {
    const phase = list[index];
    if (!phase.verdict && !(phase.kind === 'gate' && phase.repair)) continue;
    const repair = phase.repair ?? [];
    if (!Array.isArray(repair)) {
      throw new Error(`Phase "${phase.name}" has an invalid repair transition; expected an array.`);
    }
    phase.maxRounds = phase.maxRounds ?? phase.retry.maxRounds ?? maxRounds;
    const allowMissing = phase.repair === builtinPhases[phase.name]?.repair;
    const resolvedRepair = repair
      .map((reference, repairIndex) => resolveRepair(reference, phase.name, repairIndex, { allowMissing }))
      .filter(Boolean);
    const hasRepairTransition = resolvedRepair.some((repairPhase) => !repairPhase.recheck);
    phase.repair = resolvedRepair.filter((repairPhase) => !repairPhase.recheck || hasRepairTransition);
  }

  const result = [];
  for (let index = 0; index < list.length; index += 1) {
    const phase = list[index];
    if (phase.role === 'repair' && !consumedRepairs.has(index)) {
      throw new Error(
        `Phase "${phase.name}" is a repair phase and must be declared by a phase that emits a verdict or gate repair transition.`,
      );
    }
    if (!consumedRepairs.has(index)) result.push(phase);
  }
  return result;
}

function isPublishingPhase(phase) {
  return (
    phase.kind === 'publish' ||
    (phase.kind !== 'evidence' && phase.requiresCleanTree === true) ||
    phase.outputs.includes('pull-request') ||
    phase.outputs.includes('pull-request-description')
  );
}

function assertEvidencePlacement(phases, evidence) {
  const evidencePhases = phases.filter((phase) => phase.kind === 'evidence');
  if (!evidencePhases.length) return;
  const [phase, duplicate] = evidencePhases;
  if (duplicate)
    throw new Error(`Evidence phase "${duplicate.name}" duplicates "${phase.name}"; configure at most one.`);
  const index = phases.indexOf(phase);
  const verdictIndex = phases.findLastIndex((entry) => entry.verdict || entry.role === 'verdict');
  const after = phases.slice(index + 1);
  if (
    verdictIndex < 0 ||
    verdictIndex >= index ||
    phase.outputs.includes('commit') ||
    phases.slice(verdictIndex + 1, index).some(isPublishingPhase)
  ) {
    throw new Error(
      `Evidence phase "${phase.name}" must run after the final verdict and before PR description or publish.`,
    );
  }
  const publishingIndex = after.findIndex(isPublishingPhase);
  const commit =
    publishingIndex >= 0 && after.slice(0, publishingIndex).find((entry) => entry.outputs.includes('commit'));
  if (commit) {
    throw new Error(`Commit-producing phase "${commit.name}" must run before evidence phase "${phase.name}".`);
  }
  if (!evidence) throw new Error(`Phase "${phase.name}" requires an evidence config block.`);
  if (!Object.keys(evidence.scenarios).length)
    throw new Error(`Phase "${phase.name}" requires a non-empty evidence.scenarios map.`);
}

function assertPublishablePhaseOrder(resolvedPhases) {
  let violation;

  for (let publishingIndex = 0; publishingIndex < resolvedPhases.length; publishingIndex += 1) {
    if (!isPublishingPhase(resolvedPhases[publishingIndex])) continue;

    const verdictIndex = resolvedPhases.findLastIndex(
      (phase, index) => index < publishingIndex && (phase.role === 'verdict' || phase.verdict === true),
    );
    if (verdictIndex === -1) continue;

    const offenders = resolvedPhases
      .slice(verdictIndex + 1, publishingIndex)
      .filter((phase) => phase.outputs.includes('commit'))
      .map((phase) => phase.name);
    if (!offenders.length) continue;

    violation = { verdictIndex, publishingIndex, offenders };
  }

  if (violation) {
    const { verdictIndex, publishingIndex, offenders } = violation;
    throw new Error(
      `Phase order publishes an unreviewed tree: ${offenders.join(', ')} ` +
        `commit${offenders.length > 1 ? 's' : ''} after the ` +
        `"${resolvedPhases[verdictIndex].name}" verdict but before ` +
        `"${resolvedPhases[publishingIndex].name}" publishes. A commit after ` +
        `approval advances HEAD off the approved SHA and stalls publishing. Move ` +
        `${offenders.join(', ')} before the gate/review loop ` +
        `(e.g. ['implement', 'docs', 'gate', 'review', 'address', 'pr-description', 'publish']).`,
    );
  }
}

function normalizeEngineEntry(entry, phaseName, { requireName, allowFallbacks = true }) {
  // A list is a primary engine followed by its fallbacks, tried in order when
  // the one before it reports a usage limit or an unavailable provider.
  if (Array.isArray(entry)) {
    if (!allowFallbacks) throw new Error(`Engine "${phaseName}" fallbacks cannot themselves be lists.`);
    if (!entry.length) throw new Error(`Engine "${phaseName}" must list at least one engine.`);
    const [first, ...rest] = entry;
    if (first && typeof first === 'object' && !Array.isArray(first) && Object.hasOwn(first, 'fallbacks')) {
      throw new Error(`Engine "${phaseName}" sets fallbacks inside a list; use one form or the other.`);
    }
    const primary = typeof first === 'string' ? { name: first } : first;
    if (!primary || typeof primary !== 'object' || Array.isArray(primary)) {
      throw new Error(`Engine "${phaseName}" must start with a name string or descriptor object.`);
    }
    return normalizeEngineEntry({ ...primary, fallbacks: rest }, phaseName, { requireName });
  }
  const agent = typeof entry === 'string' ? { name: entry } : entry;
  if (!agent || typeof agent !== 'object') {
    throw new Error(`Engine "${phaseName}" must be a name string, descriptor object, or list of them.`);
  }
  const fields = allowFallbacks
    ? ['name', 'model', 'effort', 'agent', 'fallbacks']
    : ['name', 'model', 'effort', 'agent'];
  for (const field of Object.keys(agent)) {
    if (!fields.includes(field)) {
      throw new Error(`Engine "${phaseName}" has unknown field "${field}"; expected ${fields.join(', ')}.`);
    }
  }
  let fallbacks;
  if (agent.fallbacks !== undefined) {
    if (!Array.isArray(agent.fallbacks)) {
      throw new Error(`Engine "${phaseName}" has invalid fallbacks; expected a list of engines.`);
    }
    fallbacks = agent.fallbacks.map((fallback, index) =>
      normalizeEngineEntry(fallback, `${phaseName}.fallbacks[${index}]`, { requireName: false, allowFallbacks: false }),
    );
  }
  if (requireName && (typeof agent.name !== 'string' || !agent.name)) {
    throw new Error(`Engine "${phaseName}" is missing a non-empty name.`);
  }
  if (agent.name !== undefined && (typeof agent.name !== 'string' || !agent.name)) {
    throw new Error(`Engine "${phaseName}" is missing a non-empty name.`);
  }
  if (agent.agent !== undefined && (typeof agent.agent !== 'string' || !agent.agent.trim())) {
    throw new Error(`Engine "${phaseName}" has an invalid agent; expected a non-empty string.`);
  }
  if (agent.model !== undefined && (typeof agent.model !== 'string' || !agent.model)) {
    throw new Error(`Engine "${phaseName}" has an invalid model; expected a non-empty string.`);
  }
  if (agent.effort !== undefined && (typeof agent.effort !== 'string' || !agent.effort)) {
    throw new Error(`Engine "${phaseName}" has an invalid effort; expected a non-empty string.`);
  }
  return {
    ...(agent.name ? { name: agent.name } : {}),
    ...(agent.model ? { model: agent.model } : {}),
    ...(agent.effort ? { effort: agent.effort } : {}),
    ...(agent.agent ? { agent: agent.agent } : {}),
    ...(fallbacks ? { fallbacks } : {}),
  };
}

function normalizeEngines(engines, customAdapters) {
  if (!engines || typeof engines !== 'object' || Array.isArray(engines)) {
    throw new Error('`engines` must be an object with a `default` entry.');
  }
  const normalized = Object.fromEntries(
    Object.entries(engines).map(([phaseName, entry]) => [
      phaseName,
      normalizeEngineEntry(entry, phaseName, { requireName: phaseName === 'default' }),
    ]),
  );
  if (!normalized.default) throw new Error('`engines` must define a `default` entry.');
  normalized.default = resolveEngine(normalized.default, /** @type {Engine} */ (normalized.default), customAdapters);
  return normalized;
}

function configuredAgentPhaseNames(phases, maxRounds) {
  return normalizePhases(phases, { maxRounds })
    .flatMap((phase) => [phase, ...(phase.reviewers ?? []), ...(phase.repair ?? [])])
    .filter(hasAgent)
    .map((phase) => phase.name);
}

function hasAgent(phase) {
  return phase.kind === 'agent' || phase.kind === 'evidence';
}

function validateEngineKeys(engines, resolvedPhases, configuredPhases, maxRounds) {
  const allActive = resolvedPhases.flatMap((phase) => [phase, ...(phase.reviewers ?? []), ...(phase.repair ?? [])]);
  const active = new Set(allActive.filter(hasAgent).map((phase) => phase.name));
  const known = new Set([
    ...Object.entries(builtinPhases)
      .filter(([, phase]) => hasAgent(phase))
      .map(([name]) => name),
    ...configuredAgentPhaseNames(configuredPhases, maxRounds),
    ...Object.keys(specializedReviewPrompts).map((role) => `review-${role}`),
  ]);

  for (const key of Object.keys(engines)) {
    if (key === 'default' || active.has(key)) continue;
    if (builtinPhases[key] && !hasAgent(builtinPhases[key])) {
      throw new Error(`engines.${key} has no effect: "${key}" is not an agent phase.`);
    }
    if (known.has(key)) {
      console.error(`engines.${key} is set but "${key}" is not in this run's phases; ignoring it.`);
      continue;
    }
    const valid = ['default', ...[...active].sort()];
    throw new Error(`Unknown engines key "${key}". Valid keys: ${valid.join(', ')}.`);
  }
}

function normalizeBudget(budget) {
  if (!budget || typeof budget !== 'object' || Array.isArray(budget)) {
    throw new Error('`budget` must be an object with optional tokens, usd, and wallClockMs limits.');
  }
  const normalized = {};
  for (const field of ['tokens', 'usd', 'wallClockMs']) {
    const value = budget[field];
    if (value === undefined) continue;
    const valid =
      typeof value === 'number' &&
      Number.isFinite(value) &&
      value >= 0 &&
      (field !== 'tokens' || Number.isInteger(value));
    if (!valid) {
      const kind = field === 'tokens' ? 'a nonnegative integer' : 'a nonnegative finite number';
      throw new Error(`\`budget.${field}\` must be ${kind}.`);
    }
    normalized[field] = value;
  }
  return normalized;
}

function nonEmptyArgv(value, label) {
  if (!Array.isArray(value) || !value.length || value.some((part) => typeof part !== 'string' || !part)) {
    throw new Error(`${label} must be a non-empty array of non-empty strings.`);
  }
  return [...value];
}

function normalizeJudgeEntry(entry, label, { requireName = false } = {}) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`${label} must be an object.`);
  const allowed = [
    'name',
    'kind',
    'baseUrl',
    'command',
    'apiKeyEnv',
    'judge',
    'onRepeat',
    'minProbability',
    'timeoutMs',
  ];
  for (const key of Object.keys(entry))
    if (!allowed.includes(key)) throw new Error(`${label} has unknown key "${key}".`);
  if (requireName && (typeof entry.name !== 'string' || !entry.name))
    throw new Error(`${label}.name must name a configured judge.`);
  if (entry.name !== undefined && (typeof entry.name !== 'string' || !entry.name))
    throw new Error(`${label}.name must be a non-empty string.`);
  const kind = entry.kind ?? (typeof entry.judge === 'function' ? 'command' : undefined);
  if (!['systemone', 'command'].includes(kind)) throw new Error(`${label}.kind must be "systemone" or "command".`);
  if (kind === 'systemone') {
    const hasUrl = entry.baseUrl !== undefined;
    const hasCommand = entry.command !== undefined;
    if (hasUrl === hasCommand) throw new Error(`${label} systemone judge requires exactly one of baseUrl or command.`);
    if (hasUrl) {
      try {
        const url = new URL(entry.baseUrl);
        if (!['http:', 'https:'].includes(url.protocol)) throw new Error();
      } catch {
        throw new Error(`${label}.baseUrl must be an http(s) URL.`);
      }
      if (entry.apiKeyEnv !== undefined && (typeof entry.apiKeyEnv !== 'string' || !entry.apiKeyEnv))
        throw new Error(`${label}.apiKeyEnv must be a non-empty string.`);
    } else nonEmptyArgv(entry.command, `${label}.command`);
  } else {
    if ((entry.command === undefined) === (entry.judge === undefined))
      throw new Error(`${label} command judge requires exactly one of command or judge.`);
    if (entry.command !== undefined) nonEmptyArgv(entry.command, `${label}.command`);
    if (entry.judge !== undefined && typeof entry.judge !== 'function')
      throw new Error(`${label}.judge must be a function.`);
    if (entry.baseUrl !== undefined || entry.apiKeyEnv !== undefined)
      throw new Error(`${label} command judge does not support baseUrl or apiKeyEnv.`);
  }
  if (entry.onRepeat !== undefined && !['stall', 'continue'].includes(entry.onRepeat))
    throw new Error(`${label}.onRepeat must be "stall" or "continue".`);
  if (
    entry.minProbability !== undefined &&
    (typeof entry.minProbability !== 'number' ||
      !Number.isFinite(entry.minProbability) ||
      entry.minProbability <= 0 ||
      entry.minProbability > 1)
  )
    throw new Error(`${label}.minProbability must be a number in (0, 1].`);
  if (entry.timeoutMs !== undefined && (!Number.isInteger(entry.timeoutMs) || entry.timeoutMs <= 0))
    throw new Error(`${label}.timeoutMs must be a positive integer.`);
  return { ...entry, kind, ...(entry.command ? { command: [...entry.command] } : {}) };
}

function normalizeJudge(judge, judges) {
  if (judge === null) return null;
  if (!judge || typeof judge !== 'object' || Array.isArray(judge))
    throw new Error('`judge` must be null or an object.');
  const named = judge.name ? judges[judge.name] : null;
  if (judge.name && !named) throw new Error(`judge.name "${judge.name}" is not a key in judges.`);
  const resolved = normalizeJudgeEntry({ ...(named ?? {}), ...judge }, 'judge', { requireName: Boolean(judge.name) });
  return { onRepeat: 'stall', minProbability: 0.9, timeoutMs: 180_000, ...resolved };
}

async function importConfigFile(cwd, configPath) {
  const path = configPath ? resolve(configPath) : join(cwd, 'loop.config.mjs');
  if (configPath && !(await exists(path))) {
    throw new Error(`Loop config file does not exist: ${path}`);
  }
  return (await exists(path))
    ? ((await import(`${pathToFileURL(path).href}?t=${Date.now()}-${configImportCounter++}`)).default ?? {})
    : {};
}

/**
 * Resolve only the configured runs directory, skipping pipeline validation.
 *
 * Read-only operations (status/inspect/list/metrics) must inspect saved runs
 * even when the current pipeline config is unrunnable — for example after a
 * config change leaves a gate phase without commands, which `loadConfig`
 * rejects. They need the runs location, not a runnable pipeline, so this reads
 * `runsDir` from the config file (or the default) without normalizing engines
 * or phases.
 */
export async function loadRunsDir(cwd, configPath) {
  const configured = await importConfigFile(cwd, configPath);
  const runsDir = configured.runsDir === undefined ? defaults.runsDir : configured.runsDir;
  if (typeof runsDir !== 'string' || !runsDir.trim()) {
    throw new Error('`runsDir` must be a non-empty string.');
  }
  return runsDir;
}

function resolvePhaseOverrides(overridePhases, configuredPhases) {
  if (!Array.isArray(overridePhases)) return overridePhases;
  const byName = new Map();
  for (const entry of configuredPhases) {
    const name = typeof entry === 'string' ? entry : entry?.name;
    if (typeof name === 'string' && name && !byName.has(name)) {
      byName.set(name, entry);
    }
  }
  const validNames = [...new Set([...byName.keys(), ...Object.keys(builtinPhases)])].sort();
  return overridePhases.map((entry) => {
    if (typeof entry !== 'string') return entry;
    if (byName.has(entry)) return byName.get(entry);
    if (Object.hasOwn(builtinPhases, entry)) return entry;
    throw new Error(`Unknown phase "${entry}". Valid phases: ${validNames.join(', ')}.`);
  });
}

/** @returns {Promise<Config>} */
export async function loadConfig(cwd, overrides = {}, configPath) {
  const configured = await importConfigFile(cwd, configPath);
  const configuredPhases = Array.isArray(configured.phases) ? configured.phases : defaults.phases;
  const hasPhaseOverride = overrides.phases !== undefined;
  if (
    configured.judge == null &&
    overrides.judge &&
    Object.keys(overrides.judge).length === 1 &&
    Object.hasOwn(overrides.judge, 'onRepeat')
  ) {
    throw new Error('--on-repeat needs a configured judge; set `judge` in loop.config.mjs (see docs/judge.md).');
  }
  const merged = {
    ...defaults,
    ...configured,
    ...overrides,
    phases: hasPhaseOverride
      ? resolvePhaseOverrides(overrides.phases, configuredPhases)
      : (configured.phases ?? defaults.phases),
    // CLI judge options are partial overrides of the configured judge.  In
    // particular, --on-repeat must retain a named judge's transport.
    judge:
      overrides.judge === undefined
        ? (configured.judge ?? defaults.judge)
        : overrides.judge === null
          ? null
          : { ...(configured.judge ?? {}), ...overrides.judge },
    adapters: { ...defaults.adapters, ...configured.adapters, ...overrides.adapters },
    engines: { ...defaults.engines, ...configured.engines, ...overrides.engines },
    judges: { ...defaults.judges, ...configured.judges, ...overrides.judges },
  };
  validateMaxRounds(merged.maxRounds, '`maxRounds`');
  if (!Number.isInteger(merged.timeoutMs) || merged.timeoutMs < 0 || merged.timeoutMs > 2_147_483_647) {
    throw new Error('`timeoutMs` must be an integer from 0 (disabled) to 2147483647.');
  }
  if (typeof merged.worktrees !== 'boolean') throw new Error('`worktrees` must be a boolean.');
  for (const field of ['baseBranch', 'branchPrefix', 'runsDir']) {
    if (typeof merged[field] !== 'string' || (field !== 'branchPrefix' && !merged[field].trim())) {
      throw new Error(`\`${field}\` must be a ${field === 'branchPrefix' ? '' : 'non-empty '}string.`);
    }
  }
  if (!merged.judges || typeof merged.judges !== 'object' || Array.isArray(merged.judges))
    throw new Error('`judges` must be an object.');
  merged.judges = Object.fromEntries(
    Object.entries(merged.judges).map(([name, entry]) => [name, normalizeJudgeEntry(entry, `judges.${name}`)]),
  );
  merged.judge = normalizeJudge(merged.judge, merged.judges);
  merged.engines = normalizeEngines(merged.engines, merged.adapters);
  merged.budget = normalizeBudget(merged.budget);
  merged.decisionHook = normalizeDecisionHookConfig(merged.decisionHook, { repoRoot: cwd });
  merged.hermetic = normalizeHermeticConfig(merged.hermetic);
  if (!merged.publish || typeof merged.publish !== 'object' || Array.isArray(merged.publish)) {
    throw new Error('`publish` must be an object with backend and draft settings.');
  }
  if (
    merged.publish.backend !== undefined &&
    typeof merged.publish.backend !== 'string' &&
    (typeof merged.publish.backend !== 'object' || merged.publish.backend === null)
  ) {
    throw new Error('`publish.backend` must be "github" or a backend object.');
  }
  if (merged.publish.draft !== undefined && typeof merged.publish.draft !== 'boolean') {
    throw new Error('`publish.draft` must be a boolean.');
  }
  normalizeCommandList(merged.setup, { label: 'setup' });
  normalizeCommandList(merged.gate, { label: 'gate' });
  merged.evidence = normalizeEvidenceConfig(merged.evidence, merged.timeoutMs);
  if (merged.shell !== null && (typeof merged.shell !== 'string' || !merged.shell.trim())) {
    throw new Error('`shell` must be null (auto-detect) or a non-empty string.');
  }
  if (merged.preset !== null && (typeof merged.preset !== 'string' || !merged.preset.trim())) {
    throw new Error('`preset` must be null or a non-empty string.');
  }
  if (typeof merged.quiet !== 'boolean') {
    throw new Error('`quiet` must be a boolean.');
  }
  if (
    typeof merged.heartbeatMinutes !== 'number' ||
    !Number.isFinite(merged.heartbeatMinutes) ||
    merged.heartbeatMinutes < 0
  ) {
    throw new Error('`heartbeatMinutes` must be a nonnegative number of minutes.');
  }
  merged.resolvedPhases = normalizePhases(merged.phases, {
    maxRounds: merged.maxRounds,
    availablePhases: hasPhaseOverride ? configuredPhases : undefined,
  });
  merged.reviewRouting = normalizeReviewRouting(merged.reviewRouting);
  if (
    !Array.isArray(merged.reviewRoles) ||
    new Set(merged.reviewRoles).size !== merged.reviewRoles.length ||
    merged.reviewRoles.some((role) => !Object.hasOwn(specializedReviewPrompts, role))
  ) {
    throw new Error('`reviewRoles` must be an array of unique roles: security, api-compat, test-quality.');
  }
  if (merged.reviewRoles.length) {
    const review = merged.resolvedPhases.find((phase) => phase.name === 'review' && phase.verdict);
    if (!review) throw new Error('`reviewRoles` requires the built-in review phase.');
    review.reviewers = merged.reviewRoles.map((role) =>
      toPhase(
        {
          name: `review-${role}`,
          kind: 'agent',
          prompt: specializedReviewPrompts[role],
          verdict: true,
          reviewGroup: 'review',
          hermetic: review.hermetic,
          inputs: ['commit', 'gate-result'],
          outputs: ['verdict'],
          postconditions: ['verdict-recorded'],
          permissions: [PERMISSIONS.READ_ONLY],
        },
        0,
      ),
    );
  }
  if (merged.reviewRouting) {
    const review = merged.resolvedPhases.find((phase) => phase.name === 'review' && phase.verdict);
    if (review?.kind !== 'agent') throw new Error('`reviewRouting` requires a verdict agent phase named "review".');
    const occupiedNames = new Set(
      merged.resolvedPhases
        .flatMap((phase) => [phase, ...(phase.reviewers ?? []), ...(phase.repair ?? [])])
        .map((phase) => phase.name),
    );
    const reviewers = Array.from({ length: merged.reviewRouting.highReviewers - 1 }, (_, index) => {
      const name = `review-${index + 2}`;
      if (occupiedNames.has(name)) throw new Error(`Phase name "${name}" is reserved by reviewRouting.`);
      return {
        ...review,
        name,
        reviewGroup: review.name,
        riskReviewer: true,
        permissions: [PERMISSIONS.READ_ONLY],
        role: undefined,
        repair: undefined,
        reviewers: undefined,
      };
    });
    review.reviewers = [...reviewers, ...(review.reviewers ?? [])];
  }
  for (const phase of merged.resolvedPhases.flatMap((entry) => [
    entry,
    ...(entry.reviewers ?? []),
    ...(entry.repair ?? []),
  ])) {
    if (phase.kind === 'evidence' && phase.hermetic !== undefined) {
      throw new Error(`Evidence phase "${phase.name}" runs on the host and does not support a hermetic setting.`);
    }
    phase.hermetic = resolvePhaseHermetic(phase.hermetic, merged.hermetic, phase.kind);
  }
  assertEvidencePlacement(merged.resolvedPhases, merged.evidence);
  assertPublishablePhaseOrder(merged.resolvedPhases);
  const allResolvedPhases = merged.resolvedPhases.flatMap((phase) => [phase, ...(phase.repair ?? [])]);
  for (const phase of allResolvedPhases) {
    if (phase.commands !== undefined) normalizeCommandList(phase.commands, { label: `phases.${phase.name}.commands` });
  }
  if (allResolvedPhases.some((phase) => phase.kind === 'gate' && !(phase.commands ?? merged.gate).length)) {
    throw new Error('The pipeline has a gate phase but no gate commands; set `gate: [...]` in loop.config.mjs.');
  }
  validateEngineKeys(merged.engines, merged.resolvedPhases, configured.phases ?? defaults.phases, merged.maxRounds);
  return merged;
}

export { defaults, builtinPhases };
