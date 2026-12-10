import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);

const phases = {
  implement: 'At the end of the phase, commit the implementation',
  docs: 'Do a documentation-as-built pass',
  review: '## Machine-readable verdict',
  address: '## Blocking findings',
  'fix-gate': '## Gate commands',
  evidence: '## Task Evidence guidance',
  'pr-description': '## Boundaries',
};

export function detectPhase(prompt) {
  const phase = Object.keys(phases).find((name) => prompt.includes(phases[name]));
  if (!phase) throw new Error(`Unknown scripted agent prompt: ${prompt.slice(0, 240)}`);
  return phase;
}

export async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw error;
  }
}

export function writeJson(path, value) {
  return writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

export async function waitForFile(path, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      return await readFile(path, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await delay(25);
    }
  }
  throw new Error(`Timed out waiting for ${path}`);
}

export async function runScriptedAgent({ prompt, script, runDir, cwd }) {
  const phase = detectPhase(prompt);
  const cursorPath = join(runDir, 'script-cursor.json');
  const cursor = await readJson(cursorPath, {});
  const index = cursor[phase] ?? 0;
  const step = script[phase]?.[index];
  if (!step) throw new Error(`No scripted step for ${phase} invocation ${index + 1}`);

  cursor[phase] = index + 1;
  await writeJson(cursorPath, cursor);

  if (step.started) await writeFile(step.started, '');
  // A coordinated step can wait for another run to traverse several phases.
  if (step.waitFor) await waitForFile(step.waitFor, 90_000);
  if (step.sleepMs) await delay(step.sleepMs);
  if (step.hang) await new Promise(() => setInterval(() => {}, 1_000));
  for (const [file, contents] of Object.entries(step.write ?? {})) {
    await writeFile(join(cwd, file), contents);
  }
  if (step.commit) {
    await exec('git', ['add', '--all'], { cwd });
    await exec('git', ['commit', '-m', step.commit], { cwd });
  }
  if (step.verdict) {
    const verdictPath = /write this JSON to `([^`]+)`/.exec(prompt)?.[1];
    const reviewPath = /Write your prose review to `([^`]+)`/.exec(prompt)?.[1];
    if (!verdictPath || !reviewPath) throw new Error('Review prompt is missing artifact paths');
    await writeFile(reviewPath, `${step.verdict}\n`);
    await writeJson(verdictPath, { verdict: step.verdict, summary: step.verdict, blocking: step.blocking ?? [] });
  }
  if (step.plan) await writeJson(join(runDir, 'evidence-plan.json'), step.plan);
  if (step.writeOut) await writeFile(join(runDir, 'pr.md'), step.writeOut);
  if (step.signal) await writeFile(step.signal, '');
  return step.exit ?? 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [scriptPath, runDir] = process.argv.slice(2);
  try {
    process.stdin.setEncoding('utf8');
    let prompt = '';
    for await (const chunk of process.stdin) prompt += chunk;
    process.exitCode = await runScriptedAgent({
      prompt,
      script: await readJson(scriptPath),
      runDir,
      cwd: process.cwd(),
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
