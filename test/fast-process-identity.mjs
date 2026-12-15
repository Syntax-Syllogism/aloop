import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { win32 } from 'node:path';

// Importing this module makes the Windows process-identity probe cheap in the
// importing process. The real probe starts powershell.exe (about two seconds
// per call on a Windows runner) and runs synchronously, so every lock, command
// and liveness check in a pipeline fixture would otherwise stall the whole
// process. The fake keeps the contract callers rely on: a live pid yields a
// stable identity and a missing pid yields null (process.kill throws and the
// probe's own catch returns null, as it does for the real one).
//
// The real probe stays covered by run-read.test.mjs, which does not import
// this module. Tests that run the aloop CLI as a child process pass
// `fastProcessIdentityEnv()` so the child gets the same fake.
const PROBE_SCRIPT = /^\(Get-Process -Id (\d+) -ErrorAction Stop\)\.StartTime\.ToUniversalTime\(\)\.Ticks$/;
const INSTALLED = Symbol.for('aloop.test.fastProcessIdentity');

if (process.platform === 'win32' && !globalThis[INSTALLED]) {
  globalThis[INSTALLED] = true;
  const patched = /** @type {any} */ (childProcess);
  const execFileSync = patched.execFileSync;
  patched.execFileSync = function execFileSyncWithFastIdentity(file, args, options) {
    if (typeof file === 'string' && win32.basename(file).toLowerCase() === 'powershell.exe' && Array.isArray(args)) {
      const match = PROBE_SCRIPT.exec(args[3] ?? '');
      if (match && args[2] === '-Command') {
        process.kill(Number(match[1]), 0);
        return match[1];
      }
    }
    return Reflect.apply(execFileSync, this, [file, args, options]);
  };
  syncBuiltinESMExports();
}

/**
 * Environment for a child aloop process that should use the fast identity
 * probe too. A no-op off Windows, where the real probe is already cheap.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function fastProcessIdentityEnv(env = process.env) {
  if (process.platform !== 'win32') return env;
  const preload = `--import=${new URL(import.meta.url).href}`;
  return { ...env, NODE_OPTIONS: [env.NODE_OPTIONS, preload].filter(Boolean).join(' ') };
}
