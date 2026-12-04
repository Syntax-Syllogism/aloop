import { execFile } from 'node:child_process';
import { appendFile, readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);

const argv = process.argv.slice(2);
const [group, action, ref] = argv;
const { E2E_GH_LOG: log, E2E_REMOTE: bare, E2E_REAL_GIT: git } = process.env;
const flag = (name) => argv[argv.indexOf(name) + 1];
const body = argv.includes('--body-file') ? await readFile(flag('--body-file'), 'utf8') : undefined;
process.stdin.setEncoding('utf8');
let stdin = '';
for await (const chunk of process.stdin) stdin += chunk;
await appendFile(log, `${JSON.stringify({ argv, cwd: process.cwd(), stdin, body })}\n`);

if (group === 'auth' && action === 'status') {
  console.log('Authenticated fixture');
} else if (group === 'pr' && action === 'create') {
  console.log('https://github.com/aloop-fixtures/local/pull/1');
} else if (group === 'pr' && action === 'view') {
  const calls = (await readFile(log, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const created = calls.find(
    ({ argv: args }) => args[0] === 'pr' && args[1] === 'create' && args[args.indexOf('--head') + 1] === ref,
  );
  if (!created) {
    console.error('no pull requests found');
    process.exitCode = 1;
  } else {
    console.log(
      JSON.stringify({
        url: 'https://github.com/aloop-fixtures/local/pull/1',
        baseRefName: created.argv[created.argv.indexOf('--base') + 1],
        headRefOid: (await exec(git, ['--git-dir', bare, 'rev-parse', `refs/heads/${ref}`])).stdout.trim(),
        isDraft: created.argv.includes('--draft'),
        number: 1,
        state: 'OPEN',
      }),
    );
  }
} else {
  console.error(`Unexpected gh invocation: ${argv.join(' ')}`);
  process.exitCode = 1;
}
