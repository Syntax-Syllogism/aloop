import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { writeJson } from './fake-agent.mjs';
import { makeFixture, repoRoot } from './harness.mjs';
import { buildStubBinaries, cleanupOptions } from './sea.mjs';
import * as happyPath from './scenarios/happy-path.e2e.mjs';
import * as repairLoop from './scenarios/repair-loop.e2e.mjs';
import * as gateFix from './scenarios/gate-fix.e2e.mjs';
import * as roundCap from './scenarios/round-cap.e2e.mjs';
import * as resumeAfterKill from './scenarios/resume-after-kill.e2e.mjs';
import * as parallelRuns from './scenarios/parallel-runs.e2e.mjs';
import * as publishAttestation from './scenarios/publish-attestation.e2e.mjs';
import * as evidencePhase from './scenarios/evidence-phase.e2e.mjs';

const exec = promisify(execFile);

const core = [happyPath, repairLoop, gateFix, roundCap, resumeAfterKill, parallelRuns, publishAttestation];
const all = [...core, evidencePhase];

async function git(...args) {
  return (await exec('git', args, { cwd: repoRoot })).stdout.trim();
}

async function newOutput(out, name) {
  await mkdir(out, { recursive: true });
  const path = join(out, name);
  try {
    await mkdir(path);
    return path;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return mkdtemp(`${path}-`);
  }
}

async function runScenario(scenario, { commit, dirty, out, stubBinaries, setupError }) {
  const startedAt = new Date().toISOString();
  const checks = [];
  const check = (name, passed, detail) =>
    checks.push({ name, outcome: passed ? 'passed' : 'failed', ...(detail ? { detail } : {}) });
  let root;
  let outcome = 'passed';
  let fixtureReady = false;
  try {
    if (setupError) throw setupError;
    root = await mkdtemp(join(tmpdir(), 'aloop-e2e-'));
    await scenario.run({
      root,
      check,
      async fixture(options) {
        const fixture = await makeFixture(root, options, stubBinaries);
        fixtureReady = true;
        return fixture;
      },
    });
    if (checks.some((entry) => entry.outcome === 'failed')) outcome = 'failed';
    if (outcome === 'passed') {
      await rm(root, cleanupOptions);
      root = undefined;
    }
  } catch (error) {
    outcome = fixtureReady ? 'failed' : 'blocked';
    checks.push({ name: fixtureReady ? 'Execute scenario' : 'Set up fixture', outcome, detail: error.message });
  }

  const dir = await newOutput(out, `${startedAt.slice(0, 10)}-e2e-${scenario.name}-${commit.slice(0, 7)}`);
  const summary = {
    scenario: process.env.ALOOP_EVIDENCE_SCENARIO ?? scenario.name,
    fixtureScenario: scenario.name,
    startedAt,
    finishedAt: new Date().toISOString(),
    commit,
    dirty,
    outcome,
    checks,
  };
  if (root && outcome !== 'passed') {
    await writeJson(join(dir, 'fixture.json'), { path: root });
    Object.assign(summary, { artifacts: ['fixture.json'] });
  }
  await writeJson(join(dir, 'summary.json'), summary);
  console.log(`${scenario.name}: ${outcome} (${dir})`);
  for (const entry of checks.filter(({ outcome: result }) => result !== 'passed')) {
    console.error(`  ${entry.name}${entry.detail ? `: ${entry.detail}` : ''}`);
  }
  return outcome;
}

async function main() {
  const { values } = parseArgs({ options: { scenario: { type: 'string' }, out: { type: 'string' } } });
  const selected =
    values.scenario === 'all'
      ? all
      : values.scenario === 'core'
        ? core
        : all.filter(({ name }) => name === values.scenario);
  if (!selected.length) {
    throw new Error(
      `Usage: node test/e2e/run.mjs --scenario <all|core|${all.map(({ name }) => name).join('|')}> [--out <dir>]`,
    );
  }
  const out = resolve(values.out ?? process.env.ALOOP_EVIDENCE_OUT ?? join(repoRoot, 'docs/evidence'));
  const outInRepo = relative(repoRoot, out);
  const exclusions = ['docs/evidence'];
  if (outInRepo && !isAbsolute(outInRepo) && outInRepo !== '..' && !outInRepo.startsWith(`..${sep}`)) {
    exclusions.push(outInRepo.split(sep).join('/'));
  }
  const commit = process.env.ALOOP_APPROVED_SHA ?? (await git('rev-parse', 'HEAD'));
  const dirty = Boolean(
    await git(
      'status',
      '--porcelain',
      '--untracked-files=all',
      '--',
      '.',
      ...exclusions.map((path) => `:(exclude,literal)${path}`),
    ),
  );
  let stubBinaries;
  let setupError;
  try {
    await import('../block-real-engines.mjs');
    if (process.platform === 'win32') {
      stubBinaries = await buildStubBinaries();
    }
  } catch (error) {
    setupError = new Error(`Set up test CLI stubs: ${error.message}`);
  }
  for (const scenario of selected) {
    if ((await runScenario(scenario, { commit, dirty, out, stubBinaries, setupError })) !== 'passed')
      process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
