import { copyFile, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, win32 as windowsPath } from 'node:path';
import { adapterFor, resolvePhaseAgent } from './adapters.mjs';
import { agentPhases, diagnoseAgents } from './agents.mjs';
import { resolveWindowsExecutable, runCommand } from './command.mjs';
import { operationalContext, pathExists } from './operational-context.mjs';
import { packagePrompts } from './prompts.mjs';
import { resolveBackend } from './publish.mjs';

const packagePresets = join(dirname(packagePrompts), 'presets');

const CONFIG_HEADER = `// aloop configuration — see docs/loop.md for the full reference.
//
// REVIEW THESE before your first run:
//   baseBranch     the branch you merge into (for example, 'main' or 'master')
//   remote         set this when your repository has more than one remote
//   engines        choose the engine/model for each phase (default + per-phase)
//                  agent selects a named CLI persona; see docs/agents.md
//
// SAFE TO CHANGE anytime:
//   phases         the pipeline stages and their order
//   gate           commands that must pass before review
//   branchPrefix, maxRounds, timeoutMs
//   quiet, heartbeatMinutes  terminal output only; never changes the run
//
// Prompts live in .loop/prompts/ — edit any *.md there to change what each
// phase tells the agent. Delete a file to fall back to the packaged default.
`;

const CONFIG_FOOTER = '// happy agentic looping :)\n';

const EMBEDDED_STARTER = `export default {
  baseBranch: 'master',   // <- set to your default branch
  branchPrefix: 'feat/',
  remote: null,           // <- set this if you have more than one remote
  engines: {
    default: { name: 'claude' },
    // Any agent phase can override default; omitted fields are inherited.
    // review: { name: 'codex' },              // different engine: nothing inherited
    // docs: { model: 'claude-haiku-5-5' },    // cheaper model, same engine/effort
    // 'pr-description': { effort: 'low' },
  },
  phases: ['implement', 'docs', 'gate', 'review', 'address', 'pr-description', 'publish'],
  gate: [],               // <- e.g. ['npm test'] before review
  maxRounds: 3,
};
`;

async function isDirectory(path) {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function promptFilesIn(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => entry.name)
    .sort();
}

async function bundledPresets() {
  const entries = await readdir(packagePresets, { withFileTypes: true });
  const presets = new Map();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const root = join(packagePresets, entry.name);
    if ((await pathExists(join(root, 'loop.config.mjs'))) && (await isDirectory(join(root, 'prompts')))) {
      presets.set(entry.name, root);
    }
  }
  return presets;
}

async function resolvePresetRoot(name) {
  if (typeof name !== 'string' || !name.trim()) throw new Error('--preset requires a name.');
  const presets = await bundledPresets();
  const root = presets.get(name);
  if (root) return root;
  const available = [...presets.keys()].sort().join(', ') || '(none)';
  throw new Error(`Unknown preset "${name}". Available: ${available}.`);
}

async function renderInitConfig(presetRoot) {
  const body = presetRoot ? await readFile(join(presetRoot, 'loop.config.mjs'), 'utf8') : EMBEDDED_STARTER;
  return `${CONFIG_HEADER}\n${body.trimEnd()}\n\n${CONFIG_FOOTER}`;
}

/**
 * Scaffold a self-contained aloop configuration and editable prompt overrides.
 */
export async function init({ cwd = process.cwd(), preset = null, force = false } = {}) {
  const presetRoot = preset === null || preset === undefined ? null : await resolvePresetRoot(preset);
  const promptTargetDir = join(cwd, '.loop', 'prompts');
  const promptSources = [packagePrompts, ...(presetRoot ? [join(presetRoot, 'prompts')] : [])];
  const prompts = new Map();
  for (const sourceDir of promptSources) {
    for (const name of await promptFilesIn(sourceDir)) prompts.set(name, join(sourceDir, name));
  }

  const plan = /** @type {any[]} */ ([
    { target: join(cwd, 'loop.config.mjs'), kind: 'config' },
    ...[...prompts.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([name, source]) => ({
        target: join(promptTargetDir, name),
        source,
        kind: 'prompt',
      })),
  ]);
  const existing = [];
  for (const item of plan) {
    if (await pathExists(item.target)) existing.push(relative(cwd, item.target));
  }
  if (existing.length && !force) {
    const error = new Error(
      `Refusing to overwrite existing files:\n  ${existing.join('\n  ')}\nRe-run with --force to overwrite.`,
    );
    error.command = true;
    throw error;
  }

  await mkdir(promptTargetDir, { recursive: true });
  for (const item of plan) {
    if (item.kind === 'config') await writeFile(item.target, await renderInitConfig(presetRoot), 'utf8');
    else await copyFile(item.source, item.target);
  }
  return { preset: presetRoot ? preset : null, created: plan.map((item) => relative(cwd, item.target)), skipped: [] };
}

async function checkCommand(command, args, cwd) {
  try {
    await runCommand(command, args, { cwd });
    return { ok: true, detail: `${command} is available` };
  } catch (error) {
    return {
      ok: false,
      detail: error.code === 'ENOENT' ? `${command} is not installed` : (error.output || error.message).trim(),
    };
  }
}

function describeWindowsEngine(resolved) {
  const extension = windowsPath.extname(resolved).toLowerCase();
  const kind = extension === '.cmd' || extension === '.bat' ? 'cmd shim' : extension === '.ps1' ? 'ps1 shim' : 'exe';
  return `${kind}: ${resolved}${kind === 'exe' ? '' : ' (prompts use stdin)'}`;
}

export async function doctor(options = {}) {
  const { cwd = process.cwd(), configPath } = /** @type {any} */ (options);
  const checks = [];
  let context;
  try {
    context = await operationalContext(cwd, configPath, { validate: true });
    checks.push({ name: 'config', ok: true, detail: `loaded ${configPath ?? 'loop.config.mjs (or defaults)'}` });
  } catch (error) {
    checks.push({ name: 'config', ok: false, detail: error.message });
  }

  const repoRoot = context?.repoRoot ?? cwd;
  checks.push({ name: 'git', ...(await checkCommand('git', ['--version'], repoRoot)) });
  if (context) {
    try {
      await context.rootGit.run(['worktree', 'list', '--porcelain']);
      checks.push({ name: 'git worktree', ok: true, detail: 'worktree support is available' });
    } catch (error) {
      checks.push({ name: 'git worktree', ok: false, detail: error.message });
    }
    const agents = new Map();
    for (const phase of agentPhases(context.config)) {
      if (phase.kind !== 'agent') continue;
      const agent = resolvePhaseAgent(context.config, phase);
      agents.set(agent.name, agent);
    }
    for (const [name, agent] of agents) {
      try {
        const command = adapterFor(name, context.config.adapters).command({
          prompt: '',
          cwd: repoRoot,
          addDirs: [],
          agent,
        }).command;
        const resolved = process.platform === 'win32' ? resolveWindowsExecutable(command) : null;
        const check =
          process.platform === 'win32'
            ? {
                ok: Boolean(resolved),
                detail: resolved ? describeWindowsEngine(resolved) : 'Windows executable could not be resolved',
              }
            : await checkCommand('which', [command], repoRoot);
        checks.push({ name: `engine ${name}`, ...check });
      } catch (error) {
        checks.push({ name: `engine ${name}`, ok: false, detail: error.message });
      }
    }
  }
  if (context) {
    const diagnostics = await diagnoseAgents(context.config, { repoRoot, baseBranch: context.config.baseBranch });
    for (const diagnostic of diagnostics) {
      checks.push({
        name: `agent ${diagnostic.phase}`,
        ok: true,
        warn: diagnostic.level === 'warn',
        detail: `${diagnostic.engine} / ${diagnostic.agent}: ${diagnostic.message}`,
        code: diagnostic.code,
        hint: diagnostic.hint,
        docs: diagnostic.docs,
      });
    }
  }
  const publish = context?.config.resolvedPhases.find((phase) => phase.kind === 'publish');
  if (!publish) {
    checks.push({ name: 'publish', ok: true, detail: 'skipped (no resolved publish phase)' });
  } else {
    try {
      const { config, rootGit } = context;
      const remote = config.remote ?? (await rootGit.defaultRemote()) ?? 'origin';
      const backend = resolveBackend(config.publish.backend, repoRoot, rootGit);
      if (typeof backend.precheck !== 'function') {
        checks.push({ name: 'publish', ok: true, warn: true, detail: 'backend does not provide a precheck' });
      } else {
        await backend.precheck({
          remote,
          branch: await rootGit.currentBranch().catch(() => null),
          base: config.baseBranch,
        });
        checks.push({ name: 'publish', ok: true, detail: 'backend precheck passed' });
      }
    } catch (error) {
      checks.push({ name: 'publish', ok: false, detail: error.message });
    }
  }
  return { ok: checks.every((check) => check.ok), checks };
}
