#!/usr/bin/env node

import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isMainEntrypoint } from '../src/entrypoint.mjs';
import { readPackageVersion } from '../src/version.mjs';
import { runAgentSetup, setupSummary } from '../src/agent-setup.mjs';
import { formatEvalSummaryTable, formatEvalTable, runEval, summarizeEval } from '../src/eval.mjs';
import { withProgressOutput } from '../src/reporter.mjs';

export function usage() {
  return [
    'Usage: aloop-eval <spec.mjs> [options]',
    '',
    'Runs the task corpus and model/config matrix exported by <spec.mjs>',
    '(a default export, or named `corpus` and `matrix` exports) through the',
    'loop and reports completion, escaped defects, convergence, cost, and time.',
    '',
    `  aloop-eval agents install   ${setupSummary}`,
    '',
    'Options:',
    '      --json    Emit machine-readable JSON instead of tables',
    '      --version Print the package version',
    '  -h, --help   Show this help',
  ].join('\n');
}

export async function runEvalCli(argv, { cwd = process.cwd(), output = console } = {}) {
  if (argv.includes('--version')) {
    output.log(`aloop-eval ${await readPackageVersion()}`);
    return null;
  }
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean' },
    },
    allowPositionals: true,
    strict: true,
  });
  if (values.help || !positionals.length) {
    output.log(usage());
    return null;
  }
  const [specPath] = positionals;
  const spec = await import(pathToFileURL(resolve(cwd, specPath)).href);
  const { corpus, matrix } = spec.default ?? spec;
  if (!Array.isArray(corpus) || !Array.isArray(matrix)) {
    throw new Error(`${specPath} must export a task \`corpus\` array and a config \`matrix\` array.`);
  }
  const results = values.json
    ? await withProgressOutput(process.stderr, () => runEval({ corpus, matrix }))
    : await runEval({ corpus, matrix });
  const summaries = summarizeEval(results);
  if (values.json) {
    output.log(JSON.stringify({ results, summaries }, null, 2));
  } else {
    output.log(formatEvalTable(results));
    output.log('');
    output.log(formatEvalSummaryTable(summaries));
  }
  return { results, summaries };
}

if (isMainEntrypoint(import.meta.url)) {
  try {
    const argv = process.argv.slice(2);
    if (argv[0] === 'agents') {
      process.exitCode = await runAgentSetup('aloop-eval', argv.slice(1));
    } else {
      await runEvalCli(argv);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
