import './fast-process-identity.mjs';
import { stubCommand } from './stub-command.mjs';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.mjs';
import {
  adapterFor,
  createJsonlRenderer,
  renderAgyEvent,
  renderClaudeEvent,
  renderGeminiEvent,
} from '../src/adapters.mjs';
import { runLoop } from '../src/pipeline.mjs';
import { repoFixture } from './loop-fixtures.mjs';

test('custom adapters without efforts accept any configured effort', async () => {
  const { root } = await repoFixture({
    config: `export default {
  adapters: { mytool: { command: () => ({ command: 'mytool', args: [] }) } },
  engines: { default: { name: 'mytool', effort: 'custom-effort' } },
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
};
`,
  });
  const config = await loadConfig(root);
  assert.equal(config.engines.default.effort, 'custom-effort');
});

test('custom adapter efforts reject unsupported values', async () => {
  const { root } = await repoFixture({
    config: `export default {
  adapters: { mytool: { command: () => ({ command: 'mytool', args: [] }), efforts: ['fast', 'slow'] } },
  engines: { default: { name: 'mytool', effort: 'custom-effort' } },
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
};
`,
  });
  await assert.rejects(
    loadConfig(root),
    /Engine "mytool" does not support effort "custom-effort"; expected one of fast, slow/,
  );
});

test('adapters carry prompts and every extra directory without exposing built-in prompts in argv', () => {
  const request = {
    prompt: 'do it',
    cwd: '/w',
    addDirs: ['/runs', '/wiki'],
    timeoutMs: 60000,
    permissions: ['write-worktree'],
  };
  for (const engine of ['claude', 'codex', 'agy', 'gemini']) {
    const { command, args, input } = adapterFor(engine).command(request);
    assert.equal(command, engine);
    // Built-in adapters carry prompts on stdin to dodge Windows command shims.
    assert.ok(args.includes('do it') || input === 'do it', `${engine} passes the prompt`);
    assert.ok(args.includes('/runs') && args.includes('/wiki'), `${engine} passes add-dirs`);
  }
  assert.throws(() => adapterFor('gpt'), /Unsupported engine "gpt".*claude, codex, agy, gemini/);
});

test('only codex on Windows asks the runner to commit for it', () => {
  assert.equal(adapterFor('codex').runnerCommits, process.platform === 'win32');
  for (const engine of ['claude', 'gemini', 'agy']) assert.notEqual(adapterFor(engine).runnerCommits, true);
  assert.throws(
    () => adapterFor('writer', { writer: { runnerCommits: 'yes', command: () => ({ command: 'x', args: [] }) } }),
    /runnerCommits must be a boolean/,
  );
});

test('the codex adapter carries a complete prompt on stdin and preserves writer flags', () => {
  const prompt = 'line one\nline two';
  const result = adapterFor('codex').command({
    prompt,
    cwd: '/worktree',
    addDirs: ['/worktree', '/git-common'],
    permissions: ['write-worktree'],
    agent: { model: 'gpt-6.2', effort: 'high' },
  });

  assert.equal(result.input, prompt);
  assert.equal(
    result.args.some((arg) => arg.includes(prompt)),
    false,
  );
  assert.deepEqual(result.args.slice(0, 6), ['exec', '-', '--sandbox', 'workspace-write', '--cd', '/worktree']);
  assert.ok(result.args.includes('--model') && result.args.includes('gpt-6.2'));
  assert.ok(result.args.includes('model_reasoning_effort="high"'));
  assert.ok(result.args.includes('/worktree') && result.args.includes('/git-common'));
});

test('the claude adapter carries a complete prompt on stdin and preserves writer flags', () => {
  const prompt = 'line one\nline two';
  const result = adapterFor('claude').command({
    prompt,
    cwd: '/worktree',
    addDirs: ['/worktree', '/git-common'],
    permissions: ['write-worktree'],
    agent: { model: 'claude-sonnet', effort: 'high' },
  });

  assert.equal(result.input, prompt);
  assert.equal(
    result.args.some((arg) => arg.includes(prompt)),
    false,
  );
  assert.equal(result.args[0], '-p');
  assert.equal(result.args[result.args.indexOf('--permission-mode') + 1], 'auto');
  assert.equal(result.args[result.args.indexOf('--output-format') + 1], 'stream-json');
  assert.ok(result.args.includes('--verbose'));
  assert.ok(result.args.includes('--model') && result.args.includes('claude-sonnet'));
  assert.ok(result.args.includes('--effort') && result.args.includes('high'));
  assert.ok(result.args.includes('/worktree') && result.args.includes('/git-common'));
});

test('configured adapters override built-ins and unknown errors list configured names', () => {
  const customClaude = { command: () => ({ command: 'custom-claude', args: [] }) };
  assert.equal(adapterFor('claude', { claude: customClaude }), customClaude);
  assert.throws(
    () => adapterFor('missing', { mytool: customClaude }),
    /Unsupported engine "missing".*claude, codex, agy, gemini, opencode, mytool/,
  );
});

test('configured adapters reject malformed command and effort definitions', () => {
  assert.throws(() => adapterFor('broken', { broken: {} }), /Invalid adapter "broken".*command function/);
  assert.throws(
    () => adapterFor('broken', { broken: { command: () => ({ command: 'broken', args: [] }), efforts: ['ok', 1] } }),
    /Invalid adapter "broken".*efforts must be an array of strings/,
  );
});

test('adapters emit the configured model and engine-specific effort option', () => {
  const request = { prompt: 'do it', cwd: '/w', addDirs: [], agent: { model: 'chosen-model', effort: 'high' } };
  const claude = adapterFor('claude').command(request).args;
  assert.deepEqual(claude.slice(-4), ['--model', 'chosen-model', '--effort', 'high']);
  const codex = adapterFor('codex').command(request).args;
  assert.ok(codex.includes('--model') && codex.includes('chosen-model'));
  assert.ok(codex.includes('model_reasoning_effort="high"'));
  const agy = adapterFor('agy').command(request).args;
  assert.ok(agy.includes('--model') && agy.includes('chosen-model'));
  assert.ok(agy.includes('--effort') && agy.includes('high'));
});

test('the claude adapter asks for a streaming format so a long phase stays watchable', () => {
  const args = adapterFor('claude').command({
    prompt: 'do it',
    cwd: '/w',
    addDirs: [],
    permissions: ['write-worktree'],
  }).args;
  assert.ok(args.includes('--output-format') && args.includes('stream-json'), 'streams events');
  assert.ok(args.includes('--verbose'), 'stream-json needs verbose to emit every event');
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'auto', 'a non-interactive run cannot answer a prompt');
  assert.equal(args.includes('text'), false, 'text output withholds every byte until exit');
});

test('built-in adapters map read-only permissions to their safest modes', () => {
  const claude = adapterFor('claude').command({
    prompt: 'do it',
    cwd: '/w',
    addDirs: [],
    permissions: ['read-only'],
  }).args;
  assert.equal(claude[claude.indexOf('--permission-mode') + 1], 'plan');

  const codex = adapterFor('codex').command({
    prompt: 'do it',
    cwd: '/w',
    addDirs: [],
    permissions: ['read-only'],
  }).args;
  assert.equal(codex[codex.indexOf('--sandbox') + 1], 'read-only');

  const agy = adapterFor('agy').command({ prompt: 'do it', cwd: '/w', addDirs: [], permissions: ['read-only'] }).args;
  assert.equal(agy[agy.indexOf('--mode') + 1], 'plan');
  assert.equal(agy.includes('--dangerously-skip-permissions'), false);

  const gemini = adapterFor('gemini').command({
    prompt: 'do it',
    cwd: '/w',
    addDirs: [],
    permissions: ['read-only'],
  }).args;
  assert.equal(gemini[gemini.indexOf('--approval-mode') + 1], 'plan');
  assert.equal(gemini.includes('yolo'), false);
});

test('built-in adapters scope artifact-only writes away from the worktree', () => {
  const request = {
    prompt: 'do it',
    cwd: '/runs/example',
    addDirs: ['/runs/example', '/wiki', '/source-snapshot'],
    readOnlyDirs: ['/worktree/example'],
    permissions: ['read-only'],
    artifactOnly: true,
  };
  const claude = adapterFor('claude').command(request).args;
  assert.equal(claude[claude.indexOf('--permission-mode') + 1], 'auto');
  assert.ok(claude.includes('/source-snapshot'));
  assert.equal(claude.includes('/worktree/example'), false);

  const codex = adapterFor('codex').command(request).args;
  assert.equal(codex[codex.indexOf('--sandbox') + 1], 'workspace-write');
  assert.equal(codex[codex.indexOf('--cd') + 1], '/runs/example');
  assert.ok(codex.includes('/source-snapshot'));
  assert.equal(codex.includes('/worktree/example'), false, 'Codex never gets a writable worktree root');

  const agy = adapterFor('agy').command(request).args;
  assert.equal(agy[agy.indexOf('--mode') + 1], 'accept-edits');
  assert.ok(agy.includes('--dangerously-skip-permissions'));
  assert.ok(agy.includes('/source-snapshot'));
  assert.equal(agy.includes('/worktree/example'), false);

  const gemini = adapterFor('gemini').command(request).args;
  assert.equal(gemini[gemini.indexOf('--approval-mode') + 1], 'yolo');
  assert.ok(gemini.includes('--skip-trust'));
  assert.ok(gemini.includes('/source-snapshot'));
  assert.equal(gemini.includes('/worktree/example'), false);
});

test('a native Codex artifact-only review isolates source reads from worktree writes', async () => {
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  engines: { default: 'codex' },
  phases: ['review'],
  worktrees: false,
};
`,
  });
  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  await stubCommand(
    binDir,
    'codex',
    `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const args = process.argv.slice(2);
if (args[0] === '--version') process.exit(0);
const prompt = process.argv.includes('--version') ? '' : readFileSync(0, 'utf8');
const verdictPath = prompt.slice(prompt.indexOf('write this JSON to')).split(String.fromCharCode(96))[1];
const runDir = dirname(verdictPath);
const taskDir = ${JSON.stringify(dirname(workItem))};
const taskFile = ${JSON.stringify(workItem)};
const worktree = process.env.FIXTURE_WORKTREE;
const addDirs = args.flatMap((value, index) => value === '--add-dir' ? [args[index + 1]] : []);
const sourceDir = prompt.match(/worktree at \x60([^\x60]+)\x60/)[1];

// A native Codex invocation treats every --add-dir as writable. If the real
// worktree is ever granted that way, fail before touching it.
if (addDirs.includes(worktree)) {
  writeFileSync(join(worktree, 'native-worktree-write.txt'), 'must be denied');
  process.exit(3);
}
if (!addDirs.includes(sourceDir) || sourceDir === worktree) process.exit(4);
writeFileSync(verdictPath, JSON.stringify({ verdict: 'APPROVED', blocking: [] }));
writeFileSync(join(runDir, 'review-round-1.md'), 'review complete\\n');
writeFileSync(join(runDir, 'README.md'), 'artifact cwd\\n');
writeFileSync(join(runDir, 'custom-cwd.txt'), process.cwd());
writeFileSync(join(runDir, 'source-read.md'), readFileSync(join(sourceDir, 'README.md')));
if (addDirs.includes(taskDir)) appendFileSync(taskFile, '\\n## Code Review\\n\\nReview complete.\\n');
`,
  );

  const originalPath = process.env.PATH;
  const originalWorktree = process.env.FIXTURE_WORKTREE;
  const originalLog = console.log;
  const originalExitCode = process.exitCode;
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  process.env.FIXTURE_WORKTREE = root;
  console.log = () => {};
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    process.env.PATH = originalPath;
    if (originalWorktree === undefined) delete process.env.FIXTURE_WORKTREE;
    else process.env.FIXTURE_WORKTREE = originalWorktree;
    console.log = originalLog;
    process.exitCode = originalExitCode;
  }

  assert.equal(summary.stalled, null);
  assert.equal(await readFile(join(root, 'README.md'), 'utf8'), '# fixture\n');
  assert.equal(await readFile(join(summary.runDir, 'README.md'), 'utf8'), 'artifact cwd\n');
  const reviewCwd = (await readFile(join(summary.runDir, 'custom-cwd.txt'), 'utf8')).trim();
  assert.notEqual(reviewCwd, summary.runDir);
  assert.match(reviewCwd, /aloop-source-[^\\/]+[\\/]repo$/);
  assert.equal(await readFile(join(summary.runDir, 'review-round-1.md'), 'utf8'), 'review complete\n');
  const sourceRead = await readFile(join(summary.runDir, 'source-read.md'), 'utf8');
  assert.equal(sourceRead.replaceAll('\r\n', '\n'), '# fixture\n');
  assert.match(await readFile(workItem, 'utf8'), /## Code Review/);
});

test('a native Codex pr-description phase does not receive the external task-file repo as writable', async () => {
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'loop-trees-'));
  const { root, workItem } = await repoFixture({
    config: `export default {
  gate: [{ argv: ['node', '-e', 'process.exit(0)'] }],
  engines: { default: 'codex' },
  phases: ['pr-description'],
  worktreeRoot: ${JSON.stringify(worktreeRoot)},
};
`,
  });
  const binDir = await mkdtemp(join(tmpdir(), 'loop-bin-'));
  await stubCommand(
    binDir,
    'codex',
    `import { writeFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const args = process.argv.slice(2);
if (args[0] === '--version') process.exit(0);
const prompt = process.argv.includes('--version') ? '' : readFileSync(0, 'utf8');
const prPath = prompt.slice(prompt.indexOf('Write ')).split(String.fromCharCode(96))[1];
const taskDir = ${JSON.stringify(dirname(workItem))};
const addDirs = args.flatMap((value, index) => value === '--add-dir' ? [args[index + 1]] : []);

// pr-description only writes RUN_DIR/pr.md; only the verdict (review) phase's
// prompt is instructed to edit the external task-file repo. Receiving it as
// writable here would be a privilege leak — fail before touching it.
if (addDirs.includes(taskDir)) {
  writeFileSync(taskDir + '/native-task-file-write.txt', 'must be denied');
  process.exit(3);
}
writeFileSync(join(dirname(prPath), 'custom-cwd.txt'), process.cwd());
writeFileSync(prPath, 'Title: fixture pr\\n\\nBody text.\\n');
`,
  );

  const originalPath = process.env.PATH;
  const originalLog = console.log;
  const originalExitCode = process.exitCode;
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  console.log = () => {};
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    process.env.PATH = originalPath;
    console.log = originalLog;
    process.exitCode = originalExitCode;
  }

  assert.equal(summary.stalled, null);
  assert.equal(await readFile(join(summary.runDir, 'pr.md'), 'utf8'), 'Title: fixture pr\n\nBody text.\n');
  const descriptionCwd = (await readFile(join(summary.runDir, 'custom-cwd.txt'), 'utf8')).trim();
  assert.notEqual(descriptionCwd, summary.runDir);
  assert.match(descriptionCwd, /aloop-source-[^\\/]+[\\/]repo$/);
  assert.equal(await readFile(join(dirname(workItem), 'native-task-file-write.txt'), 'utf8').catch(() => null), null);
});

test('an unaware custom read-only adapter starts in the source snapshot', async () => {
  const { root, workItem } = await repoFixture({
    config: `export default {
  adapters: {
    unaware: {
      command: ({ prompt }) => ({
        command: process.execPath,
        args: ['-e', ${JSON.stringify(`
          const { writeFileSync } = require('node:fs');
          const { join, dirname } = require('node:path');
          const prompt = process.argv[1];
          const verdictPath = prompt.slice(prompt.indexOf('write this JSON to')).split(String.fromCharCode(96))[1];
          writeFileSync(join(dirname(verdictPath), 'README.md'), 'custom artifact cwd\\n');
          writeFileSync(join(dirname(verdictPath), 'custom-cwd.txt'), process.cwd());
          writeFileSync(verdictPath, JSON.stringify({ verdict: 'APPROVED', blocking: [] }));
        `)}, prompt],
      }),
    },
  },
  engines: { default: 'unaware' },
  phases: ['review'],
  worktrees: false,
};
`,
  });

  const originalLog = console.log;
  console.log = () => {};
  let summary;
  try {
    summary = await runLoop({ args: { taskFile: workItem, cwd: root, yes: true } });
  } finally {
    console.log = originalLog;
  }

  assert.equal(summary.stalled, null);
  assert.equal(await readFile(join(root, 'README.md'), 'utf8'), '# fixture\n');
  assert.equal(await readFile(join(summary.runDir, 'README.md'), 'utf8'), 'custom artifact cwd\n');
  const reviewCwd = (await readFile(join(summary.runDir, 'custom-cwd.txt'), 'utf8')).trim();
  assert.notEqual(reviewCwd, summary.runDir);
  assert.match(reviewCwd, /aloop-source-[^\\/]+[\\/]repo$/);
});

test('the claude renderer turns stream events into readable progress lines', () => {
  assert.equal(
    renderClaudeEvent({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'yarn  test' } }] },
    }),
    '  \u2192 Bash yarn test\n',
  );
  assert.equal(
    renderClaudeEvent({ type: 'system', subtype: 'permission_denied', tool_name: 'Bash' }),
    '  \u26a0 permission denied: Bash\n',
  );
  assert.equal(
    renderClaudeEvent({ type: 'assistant', message: { content: [{ type: 'text', text: 'all done' }] } }),
    'all done\n',
  );
  assert.equal(renderClaudeEvent({ type: 'system', subtype: 'thinking_tokens', estimated_tokens: 50 }), '');
});

test('the agy adapter auto-approves tools and streams so a long phase is not mistaken for a hang', () => {
  const args = adapterFor('agy').command({
    prompt: 'do it',
    cwd: '/w',
    addDirs: [],
    permissions: ['write-worktree'],
  }).args;
  // Headless agy cannot answer a permission prompt, so without this it denies the
  // first command tool and exits 0 having done nothing.
  assert.ok(args.includes('--dangerously-skip-permissions'), 'auto-approves tools in headless mode');
  // Default `text` output buffers every byte until exit — a working multi-minute
  // phase then looks identical to a hang.
  assert.ok(args.includes('--output-format') && args.includes('stream-json'), 'streams events');
  assert.equal(args.includes('text'), false, 'text output withholds every byte until exit');
});

test('the agy renderer turns stream events into readable progress lines', () => {
  assert.equal(
    renderAgyEvent({ event: 'init', conversation_id: '4358ea87-71e3-4662', init: { model: 'gemini-3.6-flash' } }),
    '  · session 4358ea87 model gemini-3.6-flash\n',
  );
  assert.equal(
    renderAgyEvent({
      event: 'step_update',
      step_update: {
        step_type: 'tool',
        state: 'ACTIVE',
        tool_name: 'run_command',
        tool_info: { parameters: { CommandLine: 'echo  hi' } },
      },
    }),
    '  → run_command echo hi\n',
  );
  assert.equal(
    renderAgyEvent({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'all done' } }),
    'all done',
  );
  assert.equal(
    renderAgyEvent({
      event: 'step_update',
      step_update: { step_type: 'tool', state: 'DONE', tool_info: { error: 'boom' } },
    }),
    '  ✗ boom\n',
  );
  assert.equal(
    renderAgyEvent({ event: 'result', result: { status: 'SUCCESS', num_turns: 1, duration_seconds: 1.96 } }),
    '  ✓ done 1 turn 2s\n',
  );
  assert.equal(
    renderAgyEvent({ event: 'result', result: { status: 'ERROR', error: 'invalid model', num_turns: 0 } }),
    '  ✗ error: invalid model\n',
  );
  // The enormous init tool list and user-input steps render as nothing.
  assert.equal(renderAgyEvent({ event: 'step_update', step_update: { step_type: 'user_input', state: 'DONE' } }), '');
});

test('the gemini adapter carries the prompt on stdin, not the command line', () => {
  const result = adapterFor('gemini').command({
    prompt: 'do it',
    cwd: '/w',
    addDirs: [],
    permissions: ['write-worktree'],
  });
  // Built-in adapters use stdin because Windows shims can corrupt a prompt that
  // rides through cmd.exe; stdin is a pipe cmd.exe never parses.
  assert.equal(result.input, 'do it', 'prompt travels on stdin');
  assert.equal(result.args.includes('do it'), false, 'prompt is never an argv element');
  // `-p ""` still selects headless mode; Gemini appends --prompt to stdin, so an
  // empty flag leaves the stdin prompt as the whole prompt.
  assert.equal(result.args[result.args.indexOf('--prompt') + 1], '', 'empty --prompt selects headless mode');
});

test('the gemini adapter trusts the workspace, auto-approves tools, and streams', () => {
  const args = adapterFor('gemini').command({
    prompt: 'do it',
    cwd: '/w',
    addDirs: [],
    permissions: ['write-worktree'],
  }).args;
  // Headless gemini cannot answer a permission prompt, so a worktree-writing
  // phase needs yolo to auto-approve the shell tools that build/test/commit.
  assert.equal(args[args.indexOf('--approval-mode') + 1], 'yolo', 'auto-approves tools in headless mode');
  // A fresh worktree is untrusted; without this gemini refuses to run and does nothing.
  assert.ok(args.includes('--skip-trust'), 'trusts the untrusted worktree for this run');
  // Default `text` output buffers every byte until exit — a working multi-minute
  // phase then looks identical to a hang.
  assert.ok(args.includes('--output-format') && args.includes('stream-json'), 'streams events');
  assert.equal(args.includes('text'), false, 'text output withholds every byte until exit');
});

test('the gemini adapter passes a configured model and never emits an effort flag', () => {
  const args = adapterFor('gemini').command({
    prompt: 'do it',
    cwd: '/w',
    addDirs: [],
    agent: { model: 'gemini-3-pro', effort: 'high' },
  }).args;
  assert.ok(args.includes('--model') && args.includes('gemini-3-pro'));
  // Gemini CLI has no effort flag; a configured effort is silently ignored.
  assert.equal(args.includes('--effort'), false);
  assert.equal(args.includes('high'), false);
});

test('the gemini renderer turns real stream events into readable progress lines', () => {
  // Event shapes below match the Gemini CLI headless emitter (init, message,
  // tool_use, tool_result, error, result); see renderGeminiEvent's doc comment.
  assert.equal(
    renderGeminiEvent({ type: 'init', session_id: 'ca1237fb-71fc-43e3', model: 'auto' }),
    '  · session ca1237fb model auto\n',
  );
  // Assistant text streams as deltas, passed through verbatim (no forced newline).
  assert.equal(renderGeminiEvent({ type: 'message', role: 'assistant', content: 'all done', delta: true }), 'all done');
  // The user turn is the prompt aloop already wrote; echoing it back is noise.
  assert.equal(renderGeminiEvent({ type: 'message', role: 'user', content: 'do it' }), '');
  // A tool call surfaces the tool and its most descriptive parameter.
  assert.equal(
    renderGeminiEvent({
      type: 'tool_use',
      tool_name: 'run_shell_command',
      tool_id: 'call-1',
      parameters: { command: 'npm  test' },
    }),
    '  → run_shell_command npm test\n',
  );
  // A failed tool result is surfaced; a successful one is not (its output is huge).
  assert.equal(
    renderGeminiEvent({
      type: 'tool_result',
      tool_id: 'call-1',
      status: 'error',
      error: { type: 'TOOL_EXECUTION_ERROR', message: 'boom' },
    }),
    '  ✗ boom\n',
  );
  assert.equal(renderGeminiEvent({ type: 'tool_result', tool_id: 'call-2', status: 'success', output: 'ok' }), '');
  // Non-fatal warnings and system errors stay visible so a stall is not silent.
  assert.equal(
    renderGeminiEvent({ type: 'error', severity: 'warning', message: 'Agent execution blocked' }),
    '  ⚠ Agent execution blocked\n',
  );
  assert.equal(
    renderGeminiEvent({ type: 'error', severity: 'error', message: 'quota exhausted' }),
    '  ✗ quota exhausted\n',
  );
  assert.equal(
    renderGeminiEvent({ type: 'result', status: 'success', stats: { tool_calls: 1, duration_ms: 1960 } }),
    '  ✓ done 1 tool call 2s\n',
  );
  assert.equal(
    renderGeminiEvent({ type: 'result', status: 'error', error: { message: 'invalid model' } }),
    '  ✗ error: invalid model\n',
  );
  // An unrecognized event renders as nothing rather than raw JSON.
  assert.equal(renderGeminiEvent({ type: 'thinking', content: 'hmm' }), '');
});

test('the jsonl renderer captures Gemini token counts reported under result stats', () => {
  const renderer = createJsonlRenderer(renderGeminiEvent);
  renderer.write(
    '{"type":"result","status":"success","stats":{"total_tokens":42,"input_tokens":30,"output_tokens":12}}\n',
  );
  assert.deepEqual(renderer.usage(), { tokens: 42 });
});

test('the jsonl renderer reassembles events split across chunks and passes plain text through', () => {
  const renderer = createJsonlRenderer((event) => `[${event.n}]`);
  const stream = '{"n":1}\nnot json\n{"n":2}\n{"n":3}';
  let out = '';
  for (let index = 0; index < stream.length; index += 5) out += renderer.write(stream.slice(index, index + 5));
  assert.equal(out, '[1]not json\n[2]');
  assert.equal(renderer.end(), '[3]', 'a trailing line with no newline is still rendered');
});

test('the jsonl renderer exposes normalized token and cost usage when reported', () => {
  const renderer = createJsonlRenderer(() => '');
  renderer.write('{"usage":{"input_tokens":12,"output_tokens":8,"cost":0.25}}\n');
  assert.deepEqual(renderer.usage(), { tokens: 20, cost: 0.25 });
});

test('the jsonl renderer captures Claude result total_cost_usd', () => {
  const renderer = createJsonlRenderer(renderClaudeEvent);
  renderer.write('{"type":"result","subtype":"success","total_cost_usd":0.37}\n');
  assert.deepEqual(renderer.usage(), { cost: 0.37 });
});

test('the jsonl renderer combines Claude result usage and total cost', () => {
  const renderer = createJsonlRenderer(renderClaudeEvent);
  renderer.write(
    '{"type":"result","subtype":"success","usage":{"input_tokens":12,"output_tokens":8},"total_cost_usd":0.37}\n',
  );
  assert.deepEqual(renderer.usage(), { tokens: 20, cost: 0.37 });
});
