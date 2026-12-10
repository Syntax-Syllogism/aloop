import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { stubCommand } from './stub-command.mjs';

// Test subprocesses inherit these fallback stubs. Fixtures can prepend their
// own commands ahead of them.
const pathEntries = (process.env.PATH ?? '').split(delimiter);
if (!process.env.ALOOP_TEST_CLI_GUARD || !pathEntries.includes(process.env.ALOOP_TEST_CLI_GUARD)) {
  // Canonical path: Windows runners may report TEMP as an 8.3 short name.
  const bin = realpathSync.native(mkdtempSync(join(tmpdir(), 'aloop-test-engines-')));
  process.once('exit', () => rmSync(bin, { recursive: true, force: true, maxRetries: 3 }));
  for (const command of ['claude', 'codex', 'gh', 'glab']) {
    const message = `No fixture stub for ${command}`;
    await stubCommand(bin, command, `console.error('${message}'); process.exit(1);\n`);
    if (process.platform === 'win32') {
      await writeFile(join(bin, `${command}.cmd`), `@echo ${message} 1>&2\r\n@exit /b 1\r\n`);
    }
  }
  process.env.PATH = [bin, process.env.PATH].filter(Boolean).join(delimiter);
  process.env.ALOOP_TEST_CLI_GUARD = bin;
}

if (process.platform === 'win32' && process.env.PATHEXT !== undefined) {
  const extensions = process.env.PATHEXT.split(';');
  if (!extensions.some((extension) => ['.EXE', '.CMD'].includes(extension.trim().toUpperCase()))) {
    process.env.PATHEXT = [...extensions, '.EXE', '.CMD'].join(';');
  }
}
