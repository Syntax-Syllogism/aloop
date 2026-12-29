import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { parseLoopArgs, runOperationalCommand as runCliOperationalCommand } from '../bin/loop.mjs';
import { packagePrompts } from '../src/prompts.mjs';
import { init as initScaffold } from '../src/operations.mjs';

test('init scaffolds an importable config and complete editable default prompts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'loop-init-'));
  const result = await initScaffold({ cwd: root });
  const promptNames = (await readdir(packagePrompts)).filter((name) => name.endsWith('.md')).sort();

  assert.equal(result.preset, null);
  assert.deepEqual((await readdir(join(root, '.loop', 'prompts'))).sort(), promptNames);
  const configPath = join(root, 'loop.config.mjs');
  const config = await readFile(configPath, 'utf8');
  assert.match(config, /REVIEW THESE before your first run/);
  assert.match(config, /Any agent phase can override default/);
  assert.match(config, /default \+ per-phase/);
  assert.match(config, /Prompts live in \.loop\/prompts/);
  assert.match(config, /happy agentic looping/);
  const loaded = await import(`${pathToFileURL(configPath).href}?t=${Date.now()}`);
  assert.equal(loaded.default.baseBranch, 'master');
  assert.deepEqual(loaded.default.gate, []);
});

test('init uses bundled preset config and overlays its prompts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'loop-init-preset-'));
  const result = await initScaffold({ cwd: root, preset: 'work-item' });
  const presetPrompt = await readFile(
    join(dirname(packagePrompts), 'presets', 'work-item', 'prompts', 'implement.md'),
    'utf8',
  );
  const copiedPrompt = await readFile(join(root, '.loop', 'prompts', 'implement.md'), 'utf8');
  const config = await readFile(join(root, 'loop.config.mjs'), 'utf8');

  assert.equal(result.preset, 'work-item');
  assert.equal(copiedPrompt, presetPrompt);
  assert.match(config, /gate: \['npm test'\]/);
  assert.match(config, /happy agentic looping/);
});

test('init refuses partial clobbers, supports force, and leaves extra prompts intact', async () => {
  const root = await mkdtemp(join(tmpdir(), 'loop-init-clobber-'));
  await writeFile(join(root, 'loop.config.mjs'), 'export default {};\n');

  await assert.rejects(initScaffold({ cwd: root }), /Refusing to overwrite existing files:.*loop\.config\.mjs/s);
  await assert.rejects(readdir(join(root, '.loop', 'prompts')), { code: 'ENOENT' });

  await initScaffold({ cwd: root, force: true });
  await writeFile(join(root, '.loop', 'prompts', 'custom.md'), 'keep me\n');
  await initScaffold({ cwd: root, force: true });
  assert.equal(await readFile(join(root, '.loop', 'prompts', 'custom.md'), 'utf8'), 'keep me\n');
  await assert.rejects(
    initScaffold({ cwd: root, preset: 'unknown' }),
    /Unknown preset "unknown"\. Available: maintenance-bot, work-item/,
  );
});

test('init command dispatch returns JSON scaffold results', async () => {
  const root = await mkdtemp(join(tmpdir(), 'loop-init-command-'));
  const output = [];
  const result = /** @type {any} */ (
    await runCliOperationalCommand(
      parseLoopArgs(['init', '--json']),
      /** @type {any} */ ({ cwd: root, output: { log: (line) => output.push(line) } }),
    )
  );

  assert.equal(result.preset, null);
  assert.deepEqual(JSON.parse(output[0]), result);
});
