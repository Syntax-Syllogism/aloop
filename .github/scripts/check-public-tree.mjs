import { execFileSync } from 'node:child_process';

const approvedRoots = new Set([
  '.editorconfig',
  '.github',
  '.gitignore',
  '.husky',
  '.lintstagedrc.json',
  '.markdownlint-cli2.jsonc',
  '.prettierignore',
  '.prettierrc.json',
  'CHANGELOG.md',
  'CODE_OF_CONDUCT.md',
  'CONTRIBUTING.md',
  'LICENSE',
  'README.md',
  'SECURITY.md',
  'bin',
  'commitlint.config.cjs',
  'docs',
  'docs-site',
  'examples',
  'package-lock.json',
  'package.json',
  'presets',
  'prompts',
  'scripts',
  'skills',
  'src',
  'test',
  'tsconfig.json',
]);
const gitPaths = (...args) => execFileSync('git', args, { encoding: 'utf8' }).split('\0').filter(Boolean);
const tracked = gitPaths('ls-files', '-z');
const excluded = new Set(
  process.argv.includes('--release') ? [] : gitPaths('ls-files', '-ciz', '--exclude-from=.gitignore.public'),
);
const unexpected = [...new Set(tracked.filter((path) => !excluded.has(path)).map((path) => path.split('/')[0]))]
  .filter((root) => !approvedRoots.has(root))
  .sort();

if (unexpected.length) {
  console.error(`Unexpected public release root entries:\n${unexpected.join('\n')}`);
  process.exitCode = 1;
}
