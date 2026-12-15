import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, open, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, stripVTControlCharacters } from 'node:util';
import { resolveWindowsExecutable } from './command.mjs';
import { renameReplacing } from './state.mjs';

const SKILLS_PACKAGE = 'skills@1.11.0';
// The pinned installer's engines floor. It is higher than aloop's own, so it is
// reported on failure instead of raising the package's requirement.
const SKILLS_NODE = [22, 20];
export const setupSummary = 'Install project agent instructions and skill';

const hints = {
  aloop: [
    'Use `aloop doctor` to check prerequisites and `aloop run --task-file <plan.md> --dry-run` to preview a task.',
    'Inspect or resume an existing run with `aloop status <name>` or `aloop run --resume --name <name>`.',
  ],
  'aloop-eval': [
    'Run `aloop-eval <spec.mjs>` to compare a task corpus across a config matrix. Add `--json` for machine-readable results.',
    'The spec exports `corpus` and `matrix` arrays. Keep held-out checks separate from the visible gate.',
  ],
};

/** @typedef {keyof typeof hints} ToolName */

export function setupUsage(tool) {
  return [
    `Usage: ${tool} agents install [options]`,
    '',
    'Install a managed AGENTS.md block and a copy of the bundled skill in the current directory.',
    'To target another project, change to its directory before running this command.',
    '',
    'Options:',
    '  -a, --agent <id>   Select an agent supported by the skills CLI',
    '  -y, --yes          Run the installer without prompts',
    '  -h, --help         Show this help',
  ].join('\n');
}

async function readInstructions(path) {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT') return { bytes: null, mode: null };
    throw error;
  }
  if (!info.isFile()) throw new Error(`${path} must be a regular file. Resolve symlinks before running setup.`);

  // Refuse to follow a link swapped in between the lstat and open on POSIX.
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await file.stat();
    return { bytes: await file.readFile(), mode: stat.mode & 0o7777 };
  } finally {
    await file.close();
  }
}

/** @param {Buffer | null} bytes @param {ToolName} tool */
function prepareInstructions(bytes, tool) {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let contents;
  try {
    contents = bytes ? decoder.decode(bytes) : '';
  } catch {
    throw new Error('AGENTS.md must contain valid UTF-8.');
  }
  const bom = contents.startsWith('\uFEFF') ? '\uFEFF' : '';
  const body = contents.slice(bom.length);
  const newline = /\r?\n/.exec(body)?.[0] ?? '\n';
  const start = `<!-- ${tool}:agents:start -->`;
  const end = `<!-- ${tool}:agents:end -->`;
  const lines = body.split(/\r?\n/);
  const markers = lines.filter((line) => line.includes(`<!-- ${tool}:agents:`));
  const block = [
    start,
    `## ${tool}`,
    '',
    ...hints[tool],
    `See the \`${tool}-usage\` skill for workflows and examples.`,
    end,
  ];
  if (!markers.length) {
    const separator = !body || /\r?\n\r?\n$/.test(body) ? '' : body.endsWith('\n') ? newline : newline.repeat(2);
    return bom + body + separator + block.join(newline) + newline;
  }
  const first = lines.indexOf(start);
  const last = lines.indexOf(end);
  if (markers.length !== 2 || first < 0 || last <= first || markers[0] !== start || markers[1] !== end) {
    throw new Error(`AGENTS.md has malformed or duplicate ${tool} managed block markers.`);
  }
  const offset = body.indexOf(start);
  const after = body.indexOf(end, offset) + end.length;
  const blockNewline = /\r?\n/.exec(body.slice(offset, after))[0];
  return bom + body.slice(0, offset) + block.join(blockNewline) + body.slice(after);
}

function missingNpx() {
  return new Error('npx is unavailable. Install Node.js 22.20 or newer with npm, then make sure npx is on PATH.');
}

/** @param {string} version */
export function nodeHint(version) {
  const [major, minor] = version.split('.').map(Number);
  if (major > SKILLS_NODE[0] || (major === SKILLS_NODE[0] && minor >= SKILLS_NODE[1])) return '';
  return ` (${SKILLS_PACKAGE} needs Node.js ${SKILLS_NODE.join('.')} or newer; this is ${version})`;
}

/** @param {string[]} args */
async function npxInvocation(args) {
  if (process.platform !== 'win32') return { command: 'npx', args };
  const npx = resolveWindowsExecutable('npx');
  if (!npx) throw missingNpx();
  if (extname(npx).toLowerCase() === '.exe') return { command: npx, args };
  // npm's Windows shims live beside node_modules/npm. Invoke the JS entry
  // point directly so paths and agent arguments never go through cmd.exe.
  const entry = join(dirname(npx), 'node_modules', 'npm', 'bin', 'npx-cli.js');
  const npmEntry = await lstat(entry).catch((error) => {
    if (error.code === 'ENOENT') throw missingNpx();
    throw error;
  });
  if (!npmEntry.isFile()) throw missingNpx();
  const node =
    resolveWindowsExecutable(join(dirname(npx), 'node.exe')) ??
    resolveWindowsExecutable('node.exe') ??
    process.execPath;
  return { command: node, args: [entry, ...args] };
}

/** @param {string} cwd @param {string} skill @param {string[]} options @param {boolean} unattended */
async function installSkill(cwd, skill, options, unattended) {
  const source = fileURLToPath(new URL(`../skills/${skill}/`, import.meta.url));
  const { command, args } = await npxInvocation([
    '--yes',
    SKILLS_PACKAGE,
    'add',
    source,
    '--skill',
    skill,
    '--project',
    '--copy',
    '--no-lockfile',
    '--no-gitignore',
    ...options,
    ...(unattended ? ['--yes', '--json'] : []),
  ]);
  let stdout = '';
  const status = await new Promise((onClose, reject) => {
    const child = spawn(command, args, { cwd, stdio: ['inherit', 'pipe', 'inherit'] });
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
      if (!unattended) process.stdout.write(chunk);
    });
    child.once('error', (error) => reject(error.code === 'ENOENT' ? missingNpx() : error));
    child.once('close', (code, signal) => onClose({ code, signal }));
  });
  if (status.signal === 'SIGINT' || status.code === 130) return { code: 130, reason: 'installation cancelled' };
  if (status.signal || status.code !== 0) {
    return { code: status.code || 1, reason: `installer exited with ${status.signal ?? `code ${status.code}`}` };
  }

  // The pinned CLI reports interactive cancellation with exit code zero.
  // JSON supplies an explicit result in unattended mode and requires --yes.
  if (!unattended) {
    const report = stripVTControlCharacters(stdout);
    if (report.includes('Installation cancelled')) return { code: 130, reason: 'installation cancelled' };
    if (/^[◇o] +Installed 1 skill +[─-]/m.test(report)) return { code: 0 };
  } else {
    try {
      const results = JSON.parse(stdout);
      if (
        results.length === 1 &&
        results[0].name === skill &&
        results[0].status === 'installed' &&
        results[0].mode === 'copy' &&
        results[0].scope === 'project' &&
        results[0].agents?.length
      ) {
        return { code: 0 };
      }
    } catch {
      return { code: 1, reason: 'installer returned an invalid result' };
    }
  }
  return { code: 1, reason: 'installer did not confirm a project skill copy' };
}

async function writeInstructions(path, before, contents) {
  if (before.bytes?.equals(Buffer.from(contents))) return;
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, contents, { flag: 'wx', mode: before.mode ?? 0o666 });
    if (before.mode !== null) await chmod(temporary, before.mode);
    const latest = await readInstructions(path);
    const unchanged = latest.bytes === null ? before.bytes === null : before.bytes?.equals(latest.bytes);
    if (before.mode !== latest.mode || !unchanged) {
      throw new Error('AGENTS.md changed while preparing the write. Run setup again to preserve the new edits.');
    }
    await renameReplacing(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** @param {ToolName} tool @param {string[]} argv */
export async function runAgentSetup(
  tool,
  argv,
  { cwd = process.cwd(), output = console, nodeVersion = process.versions.node } = {},
) {
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h') {
    output.log(setupUsage(tool));
    return 0;
  }
  const skill = `${tool}-usage`;
  try {
    if (argv[0] !== 'install') throw new Error(`Unknown agents subcommand: ${argv[0]}`);
    const { values } = parseArgs({
      args: argv.slice(1),
      options: {
        agent: { type: 'string', short: 'a', multiple: true },
        yes: { type: 'boolean', short: 'y' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    if (values.help) {
      output.log(setupUsage(tool));
      return 0;
    }
    const agents = values.agent ?? [];
    if (agents.length > 1 || agents.some((agent) => !/^(?:[a-z0-9][a-z0-9-]*|\*)$/.test(agent))) {
      throw new Error('Pass one valid skills agent ID with --agent.');
    }
    const project = await realpath(resolve(cwd));
    const path = join(project, 'AGENTS.md');
    prepareInstructions((await readInstructions(path)).bytes, tool);
    const result = await installSkill(project, skill, agents.length ? ['--agent', agents[0]] : [], !!values.yes);
    if (result.code !== 0) {
      const hint = result.code === 130 ? '' : nodeHint(nodeVersion);
      output.error(
        `${skill}: ${result.reason}${hint}. AGENTS.md was left unchanged. Rerun setup after resolving the installer issue.`,
      );
      return result.code;
    }
    try {
      const current = await readInstructions(path);
      await writeInstructions(path, current, prepareInstructions(current.bytes, tool));
    } catch (error) {
      output.error(`Installed ${skill}, but could not update AGENTS.md: ${error.message} Rerun setup to finish.`);
      return 1;
    }
    output.log(`Installed ${skill} and updated ${path}.`);
    return 0;
  } catch (error) {
    output.error(`Setup failed before updating AGENTS.md: ${error.message}`);
    return 1;
  }
}
