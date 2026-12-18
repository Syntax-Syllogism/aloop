import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const manifest = JSON.parse(readFileSync(new URL('../docs-site/package.json', import.meta.url), 'utf8'));
const lock = JSON.parse(readFileSync(new URL('../docs-site/package-lock.json', import.meta.url), 'utf8'));

test('docs-site dependencies can be installed from the public npm registry', () => {
  assert.deepEqual(lock.packages[''].dependencies, manifest.dependencies);
  for (const [name, entry] of Object.entries(lock.packages)) {
    if (name === '') continue;
    assert.equal(new URL(entry.resolved).origin, 'https://registry.npmjs.org', name);
  }
});

test('docs-theme includes self-hosted fonts', () => {
  const theme = lock.packages['node_modules/@syntax-syllogism/docs-theme'];
  for (const font of ['@fontsource/jetbrains-mono', '@fontsource/plus-jakarta-sans']) {
    assert.ok(theme.dependencies[font], `missing theme dependency ${font}`);
    assert.ok(lock.packages[`node_modules/${font}`], `missing locked dependency ${font}`);
  }
});
