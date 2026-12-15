import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative, win32 } from 'node:path';

const outcomes = /** @type {const} */ (['passed', 'skipped', 'blocked', 'failed']);
const hasText = (value) => typeof value === 'string' && Boolean(value.trim());
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isSha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value);
const isTimestamp = (value) =>
  typeof value === 'string' &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value) &&
  Number.isFinite(Date.parse(value)) &&
  new Date(`${value.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) === value.slice(0, 10);

export function validateEvidenceSummary(summary, { approvedSha, scenario = undefined }) {
  if (!isRecord(summary)) return { valid: false, problems: ['summary must be an object'] };

  const problems = [];
  if (summary.schemaVersion !== undefined && summary.schemaVersion !== 1) problems.push('unsupported schemaVersion');
  if (typeof summary.scenario !== 'string' || !/^[a-z][a-z0-9-]*$/.test(summary.scenario)) {
    problems.push('invalid or missing scenario');
  } else if (scenario !== undefined && summary.scenario !== scenario) {
    problems.push(`scenario mismatch: ${summary.scenario} != ${scenario}`);
  }
  const started = isTimestamp(summary.startedAt);
  const finished = isTimestamp(summary.finishedAt);
  if (!started) problems.push('startedAt must be an ISO timestamp');
  if (!finished) problems.push('finishedAt must be an ISO timestamp');
  if (started && finished && Date.parse(summary.finishedAt) < Date.parse(summary.startedAt)) {
    problems.push('finishedAt precedes startedAt');
  }
  if (!isSha(summary.commit)) problems.push('commit must be a 40-hex SHA');
  else if (summary.commit.toLowerCase() !== approvedSha.toLowerCase()) {
    problems.push(`commit mismatch: ${summary.commit} != ${approvedSha}`);
  }
  if (summary.dirty !== false) problems.push(summary.dirty === true ? 'dirty tree' : 'dirty must be false');
  if (!outcomes.includes(summary.outcome)) problems.push(`unknown outcome ${JSON.stringify(summary.outcome)}`);
  if (!Array.isArray(summary.checks)) problems.push('checks must be an array');
  else {
    for (const [index, check] of summary.checks.entries()) {
      if (
        !isRecord(check) ||
        !hasText(check.name) ||
        !outcomes.includes(check.outcome) ||
        (check.detail !== undefined && typeof check.detail !== 'string')
      ) {
        problems.push(`invalid check at index ${index}`);
      }
    }
  }
  if (
    summary.artifacts !== undefined &&
    (!Array.isArray(summary.artifacts) ||
      summary.artifacts.some(
        (path) => !hasText(path) || path.includes('\0') || win32.parse(path).root || path.split(/[\\/]/).includes('..'),
      ))
  ) {
    problems.push('artifacts must be an array of relative paths without ".."');
  }
  return { valid: problems.length === 0, problems };
}

export function normalizeEvidencePlan(plan, catalog, warn) {
  if (!isRecord(plan) || !Array.isArray(plan.selected) || !Array.isArray(plan.skipped)) {
    throw new Error('expected selected and skipped arrays');
  }
  const names = new Set();
  const validateEntries = (entries) =>
    entries
      .filter((entry) => {
        if (!isRecord(entry) || !hasText(entry.name)) {
          throw new Error('each plan entry needs a name and a reason');
        }
        if (!Object.hasOwn(catalog, entry.name)) {
          warn(`unknown evidence scenario "${entry.name}" ignored`);
          return false;
        }
        if (!hasText(entry.reason)) throw new Error(`evidence scenario "${entry.name}" needs a reason`);
        if (names.has(entry.name)) throw new Error(`duplicate evidence scenario "${entry.name}"`);
        names.add(entry.name);
        return true;
      })
      .map(({ name, reason }) => ({ name, reason: reason.trim() }));
  const selected = validateEntries(plan.selected);
  const skipped = validateEntries(plan.skipped);
  const missing = Object.keys(catalog).filter((name) => !names.has(name));
  if (missing.length) {
    throw new Error(
      `evidence plan must select or skip each catalog scenario with a reason; missing: ${missing.join(', ')}`,
    );
  }
  if (!selected.length && !hasText(plan.reason) && !skipped.length) {
    throw new Error('an empty selection needs a reason');
  }
  const reason = hasText(plan.reason) ? plan.reason.trim() : skipped.map((entry) => entry.reason).join('; ');
  return { selected, skipped, ...(!selected.length ? { reason } : {}) };
}

export function evidenceResources(resources) {
  return Object.fromEntries(
    Object.entries(resources).map(([name, value]) => [
      `ALOOP_EVIDENCE_${name.toUpperCase()}`,
      value
        .replace(/^~(?=$|[\\/])/, () => homedir())
        .replace(
          /\$\{([a-z_][a-z0-9_]*)\}|\$([a-z_][a-z0-9_]*)/gi,
          (match, braced, bare) => process.env[braced ?? bare] ?? match,
        ),
    ]),
  );
}

export function latestEvidence(entries, approvedSha = undefined) {
  const entry = entries.findLast((candidate) => candidate.role === 'evidence' && candidate.evidence);
  return entry && (approvedSha === undefined || entry.inputSha === approvedSha) ? entry.evidence : null;
}

function tableCell(value) {
  return value
    .replace(/\s+/g, ' ')
    .slice(0, 300)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[\\|`*_\[\]~!]/g, '\\$&');
}

/** @param {import('./types.js').EvidenceResult | null} evidence */
export function evidenceMarkdown(evidence) {
  if (!evidence) return '';
  const lines = ['## Evidence', ''];
  if (evidence.outcome === 'none-selected') {
    lines.push(`No evidence scenarios selected: ${tableCell(evidence.plan.reason)}`);
  } else if (evidence.reason) {
    lines.push(
      `${evidence.outcome === 'skipped' ? 'Evidence skipped' : 'Evidence needs attention'}: ${tableCell(evidence.reason)}`,
    );
  }
  if (evidence.receipts.length || evidence.plan?.skipped.length) {
    lines.push('', '| Scenario | Outcome | Valid manifest | Reason |', '| --- | --- | --- | --- |');
    for (const receipt of evidence.receipts) {
      const selection = evidence.plan?.selected.find(({ name }) => name === receipt.scenario);
      lines.push(
        `| ${receipt.scenario} | ${receipt.outcome} | ${receipt.valid ? 'yes' : 'no'} | ${tableCell(receipt.problems.join('; ') || selection?.reason || '')} |`,
      );
    }
    for (const { name, reason } of evidence.plan?.skipped ?? []) {
      lines.push(`| ${name} | skipped | — | ${tableCell(reason)} |`);
    }
  }
  return lines.join('\n');
}

async function readStat(path) {
  return lstat(path).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

// Never follow directory symlinks in a provider's output or at the configured path.
async function assertOutputDirectory(root, parts) {
  let path = root;
  for (const part of parts) {
    path = join(path, part);
    const info = await readStat(path);
    if (info && !info.isDirectory()) throw new Error(`evidence output is not a directory: ${path}`);
  }
}

async function findSummaries(dir) {
  const paths = [];
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) paths.push(...(await findSummaries(path)));
    else if (entry.name === 'summary.json' && entry.isFile()) paths.push(path);
  }
  return paths;
}

/** @returns {Promise<import('./types.js').EvidenceReceipt>} */
async function scenarioReceipt(name, approvedSha, created, receiptDir, durationMs, commandProblem) {
  const summaryPaths = [];
  const problems = [];
  let outcome = /** @type {import('./types.js').EvidenceOutcome} */ ('passed');
  for (const [index, path] of created.entries()) {
    const contents = await readFile(path, 'utf8');
    const copy = join(receiptDir, `${name}${index ? `.${index + 1}` : ''}.summary.json`);
    await writeFile(copy, contents, { flag: 'wx' });
    summaryPaths.push(copy);
    let summary;
    try {
      summary = JSON.parse(contents);
    } catch {
      problems.push(`${path}: malformed JSON`);
      continue;
    }
    const validation = validateEvidenceSummary(summary, { approvedSha, scenario: name });
    problems.push(...validation.problems.map((problem) => (created.length === 1 ? problem : `${path}: ${problem}`)));
    if (validation.valid && outcomes.indexOf(summary.outcome) > outcomes.indexOf(outcome)) outcome = summary.outcome;
  }
  if (summaryPaths.length === 0) problems.push('no summary.json written');
  const valid = problems.length === 0;
  if (commandProblem) {
    problems.push(commandProblem);
    if (outcome === 'passed' || outcome === 'skipped') outcome = 'failed';
  }
  return {
    scenario: name,
    outcome: valid ? outcome : 'invalid',
    valid,
    problems,
    summaryPath: summaryPaths[0] ?? null,
    ...(summaryPaths.length > 1 ? { summaryPaths } : {}),
    durationMs,
  };
}

function within(root, path) {
  const fromRoot = relative(root, path);
  return !isAbsolute(fromRoot) && fromRoot.split(/[\\/]/)[0] !== '..';
}

const inEvidenceDir = (dir, path) => dir && path.startsWith(`${dir}/`);
const pathspec = (dir) => `:(literal)${dir}`;
const nulPaths = (value) => value.split('\0').filter(Boolean);

export async function evidenceWorktreePaths(git) {
  const { stdout } = await git.run([
    'status',
    '--porcelain=v1',
    '-z',
    '--no-renames',
    '--untracked-files=all',
    '--ignore-submodules=none',
  ]);
  return nulPaths(stdout).map((entry) => entry.slice(3));
}

export async function cleanupEvidenceDirectory(git, dir, approvedSha) {
  const spec = pathspec(dir);
  const indexed = await git.output(['ls-files', '-z', '--', spec]);
  const tracked = await git.output(['ls-tree', '-r', '-z', approvedSha, '--', dir]);
  if (indexed || tracked) await git.run(['restore', '--source', approvedSha, '--staged', '--worktree', '--', spec]);
  await git.run(['clean', '-fd', '--', spec]);
}

export async function inspectEvidenceCommit(git, dir, approvedSha, head) {
  const parents = await git.output(['rev-list', '--parents', '-n', '1', head]);
  if (parents !== `${head} ${approvedSha}`) return ['HEAD is not a single commit on the approved SHA'];
  const { stdout } = await git.run(['diff', '--name-only', '-z', '--no-renames', approvedSha, head, '--']);
  const paths = nulPaths(stdout);
  return paths.length ? paths.filter((path) => !inEvidenceDir(dir, path)) : ['evidence commit has no changes'];
}

async function protectWorktree(git, dir, approvedSha, branch) {
  const paths = await evidenceWorktreePaths(git);
  const outside = paths.filter((path) => !inEvidenceDir(dir, path));
  if ((await git.revParse()) !== approvedSha) outside.push('HEAD changed during evidence execution');
  if ((await git.currentBranch().catch(() => null)) !== branch)
    outside.push('checked-out branch changed during evidence execution');
  return { paths, outside };
}

async function captureEvidencePatch(git, worktree, dir, approvedSha, paths, name, warn, patch) {
  let size = 0;
  for (const path of paths) size += (await readStat(join(worktree, path)))?.size ?? 0;
  if (size > 1024 * 1024) warn(`evidence for ${name} exceeds 1 MiB in ${dir}`);
  const spec = pathspec(dir);
  await git.run(['add', '-A', '--', spec]);
  await git.run([
    'diff',
    '--cached',
    '--binary',
    '--full-index',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    `--output=${patch}`,
    approvedSha,
    '--',
    spec,
  ]);
  await cleanupEvidenceDirectory(git, dir, approvedSha);
  return (await lstat(patch)).size > 0;
}

/** Execute the approved plan using injected process and recording operations. */
export async function executeEvidence({
  git,
  config,
  plan,
  worktree,
  runDir,
  approvedSha,
  attempt,
  execute,
  onReceipt,
  warn,
}) {
  const { dir, resources } = config;
  const receiptDir = join(runDir, 'evidence');
  const outDir = dir ? join(worktree, dir) : receiptDir;
  const branch = await git.currentBranch();
  const receipts = /** @type {import('./types.js').EvidenceReceipt[]} */ ([]);
  const result = { receipts, committed: false, reason: undefined, stalled: undefined };
  const scopeError = (paths) =>
    `evidence commit touched files outside ${dir ?? 'the run output directory'}: ${paths.join(', ')}`;
  const patches = [];
  let patchDir;
  try {
    await assertOutputDirectory(runDir, ['evidence']);
    if (dir) {
      if (within(outDir, runDir) || within(runDir, outDir)) throw new Error('evidence.dir overlaps the run directory');
      await assertOutputDirectory(worktree, dir.split('/'));
    }
    if (await readStat(receiptDir)) {
      const archive = await mkdtemp(join(runDir, 'evidence-history-'));
      await rename(receiptDir, join(archive, 'evidence'));
    }
    await mkdir(receiptDir, { recursive: true });
    for (const { name } of plan.selected) {
      await mkdir(outDir, { recursive: true });
      const before = new Set(await findSummaries(outDir));
      const started = performance.now();
      let problem;
      try {
        await execute(name, {
          ...process.env,
          ...evidenceResources(resources),
          ALOOP_EVIDENCE_SCENARIO: name,
          ALOOP_EVIDENCE_OUT: outDir,
          ALOOP_APPROVED_SHA: approvedSha,
          ALOOP_RUN_DIR: runDir,
          ALOOP_WORKTREE: worktree,
        });
      } catch (error) {
        problem = error.timedOut
          ? 'scenario command timed out'
          : `scenario command failed (${error.code ?? 'see log'})`;
      }

      const { paths, outside } = await protectWorktree(git, dir, approvedSha, branch);
      if (outside.length) return { ...result, stalled: scopeError(outside) };
      await assertOutputDirectory(dir ? worktree : runDir, dir ? dir.split('/') : ['evidence']);
      await mkdir(outDir, { recursive: true });
      const created = (await findSummaries(outDir)).filter((path) => !before.has(path));
      const receipt = await scenarioReceipt(
        name,
        approvedSha,
        created,
        receiptDir,
        Math.round(performance.now() - started),
        problem,
      );
      receipts.push(receipt);
      await onReceipt(receipt);
      if (dir && paths.length) {
        patchDir ??= await mkdtemp(join(tmpdir(), 'aloop-evidence-patches-'));
        const patch = join(patchDir, `${patches.length}.patch`);
        if (await captureEvidencePatch(git, worktree, dir, approvedSha, paths, name, warn, patch)) patches.push(patch);
      }
    }
    if (patches.length) {
      for (const patch of patches) await git.run(['apply', '--index', '--binary', patch]);
      const shortSha = await git.output(['rev-parse', '--short', approvedSha]);
      await git.run([
        'commit',
        '-m',
        `chore(evidence): ${plan.selected.map(({ name }) => name).join(', ')} @ ${shortSha}`,
        '-m',
        `Aloop-Evidence-Attempt: ${attempt}`,
      ]);
      const head = await git.revParse();
      const violations = [
        ...(await inspectEvidenceCommit(git, dir, approvedSha, head)),
        ...(await evidenceWorktreePaths(git)),
      ];
      if ((await git.currentBranch().catch(() => null)) !== branch) violations.push('checked-out branch changed');
      if (violations.length) return { ...result, stalled: scopeError(violations) };
      result.committed = true;
    }
  } catch (error) {
    const { paths, outside } = await protectWorktree(git, dir, approvedSha, branch);
    if (outside.length) return { ...result, stalled: scopeError(outside) };
    if (dir && paths.length) {
      try {
        await cleanupEvidenceDirectory(git, dir, approvedSha);
      } catch (cleanupError) {
        return { ...result, stalled: scopeError([`could not restore ${dir}: ${cleanupError.message}`]) };
      }
    }
    result.reason = `evidence execution failed: ${error.message.split('\n')[0]}`;
  } finally {
    if (patchDir) await rm(patchDir, { recursive: true, force: true });
  }
  return result;
}
