import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('../scripts/test.mjs', import.meta.url));

test('test runner selects quarantined Node tests by escaped full name', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'aloop-test-runner-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'test', 'nested'), { recursive: true });
  mkdirSync(join(cwd, '.ss-bot'));
  writeFileSync(join(cwd, 'test', 'block-real-engines.mjs'), "process.env.TEST_RUNNER_FIXTURE_PRELOADED = 'yes';\n");
  writeFileSync(
    join(cwd, 'test', 'nested', 'fixture.test.mjs'),
    `import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

assert.equal(process.env.TEST_RUNNER_FIXTURE_PRELOADED, 'yes');
describe('outer', () => {
  describe('other', () => {
    test('leaf [1]', () => assert.fail('quarantined leaf ran'));
    test('leaf 1', () => console.log('regex decoy ran'));
  });
});
describe('different', () => {
  test('leaf [1]', () => console.log('same leaf ran'));
});
test('prefix outer other leaf [1] suffix', () => console.log('longer name ran'));
test('non-Node entry', () => console.log('non-Node entry ran'));
test('second', () => assert.fail('second quarantined test ran'));
`,
  );

  function run(...args) {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, [runner, '--test-reporter=tap', ...args], {
      cwd,
      encoding: 'utf8',
      env,
    });
    assert.ifError(result.error);
    assert.equal(result.stderr, '');
    return result;
  }

  function writeQuarantine(tests) {
    writeFileSync(join(cwd, '.ss-bot', 'quarantine.json'), JSON.stringify({ version: 1, tests }));
  }

  const baseline = run();
  assert.equal(baseline.status, 1, baseline.stdout);
  assert.match(baseline.stdout, /^TAP version /);
  assert.match(baseline.stdout, /quarantined leaf ran/);
  assert.match(baseline.stdout, /second quarantined test ran/);
  const missing = run('--quarantined-only');
  assert.equal(missing.status, 0);
  assert.equal(missing.stdout, '');

  writeQuarantine([]);
  const empty = run();
  assert.equal(empty.status, baseline.status, empty.stdout);
  assert.match(empty.stdout, /quarantined leaf ran/);
  assert.match(empty.stdout, /second quarantined test ran/);
  const emptyOnly = run('--quarantined-only');
  assert.equal(emptyOnly.status, 0);
  assert.equal(emptyOnly.stdout, '');

  writeQuarantine([
    {
      adapter: 'node',
      id: 'test/nested/fixture.test.mjs::outer other leaf [1]',
      name: 'outer other leaf [1]',
    },
    { adapter: 'node', id: 'test/nested/fixture.test.mjs::second', name: 'second' },
    { adapter: 'go', name: 'non-Node entry' },
  ]);
  const normal = run();
  assert.equal(normal.status, 0, normal.stdout);
  assert.match(normal.stdout, /regex decoy ran/);
  assert.match(normal.stdout, /same leaf ran/);
  assert.match(normal.stdout, /longer name ran/);
  assert.match(normal.stdout, /non-Node entry ran/);

  const quarantined = run('--quarantined-only');
  assert.equal(quarantined.status, 1, quarantined.stdout);
  assert.match(quarantined.stdout, /quarantined leaf ran/);
  assert.match(quarantined.stdout, /second quarantined test ran/);
  assert.doesNotMatch(quarantined.stdout, /(?:regex decoy|same leaf|longer name|non-Node entry) ran/);
});

test('Windows CI runs two test files at a time only on hosted runners', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8').replaceAll(
    '\r\n',
    '\n',
  );
  const windowsJob = workflow.slice(workflow.indexOf('\n  windows-native:'), workflow.indexOf('\n  public-tree:'));

  // npm.cmd, because PowerShell's npm.ps1 shim can swallow the `--`.
  assert.ok(
    windowsJob.includes(
      "- name: Test full suite\n        run: npm.cmd test -- ${{ runner.environment == 'github-hosted' && '--test-concurrency=2' || '' }}\n",
    ),
  );
  assert.equal(workflow.match(/--test-concurrency=/g)?.length, 1);
});
