import { spawn } from 'node:child_process';
import { existsSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { win32 as windowsPath } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { processIdentity } from './process-identity.mjs';

export function signalProcessGroup(pid, signal, options = {}) {
  const { platform = process.platform, spawnImpl = spawn, onFailure } = /** @type {any} */ (options);
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  if (platform === 'win32') {
    const handleFailure =
      onFailure ??
      (() => {
        try {
          process.kill(pid, signal);
        } catch (error) {
          if (error.code !== 'ESRCH') throw error;
        }
      });
    let killer;
    try {
      killer = spawnImpl('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {
      handleFailure();
      return false;
    }
    const addListener = killer?.once ?? killer?.on;
    if (!addListener) {
      handleFailure();
      return false;
    }
    let completed = false;
    const fail = () => {
      if (completed) return;
      completed = true;
      handleFailure();
    };
    addListener.call(killer, 'error', fail);
    addListener.call(killer, 'close', (code) => {
      if (completed) return;
      completed = true;
      if (code !== 0) handleFailure();
    });
    killer?.unref?.();
    return true;
  }
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
    return false;
  }
}

const WINDOWS_EXECUTABLE_EXTENSIONS = ['.COM', '.EXE', '.BAT', '.CMD', '.PS1'];
const WINDOWS_CMD_SAFE_LINE_LENGTH = 8000;
const WINDOWS_CMD_METACHARACTERS = /[%!^&|<>()]/;

export class WindowsCmdShimArgumentError extends Error {
  constructor(executable, reason) {
    super(
      `Windows command shim ${JSON.stringify(executable)} cannot safely receive ${reason}; adapters must send prompts via stdin.`,
    );
    this.name = 'WindowsCmdShimArgumentError';
    this.code = 'ERR_WINDOWS_CMD_SHIM_ARGUMENT';
  }
}

function assertWindowsShimInvocationIsSafe(executable, args) {
  const invocationParts = [executable, ...args];
  if (invocationParts.some((part) => /[\r\n]/.test(part))) {
    throw new WindowsCmdShimArgumentError(executable, 'a shim path or argument containing a newline');
  }
  if (invocationParts.some((part) => WINDOWS_CMD_METACHARACTERS.test(part))) {
    throw new WindowsCmdShimArgumentError(
      executable,
      'a shim path or argument containing a command-shell metacharacter',
    );
  }
  const commandLineLength = invocationParts.join(' ').length;
  if (commandLineLength > WINDOWS_CMD_SAFE_LINE_LENGTH) {
    throw new WindowsCmdShimArgumentError(
      executable,
      `a command line longer than ${WINDOWS_CMD_SAFE_LINE_LENGTH} characters`,
    );
  }
}

function environmentValue(env, name) {
  if (env[name] !== undefined) return env[name];
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key ? env[key] : undefined;
}

export function resolveWindowsExecutable(command, env = process.env, options = {}) {
  const { fileExists = existsSync, realPath = realpathSync.native } = /** @type {any} */ (options);
  const pathEntries = (environmentValue(env, 'PATH') ?? '').split(';').filter(Boolean);
  const pathExtensions = (environmentValue(env, 'PATHEXT') ?? WINDOWS_EXECUTABLE_EXTENSIONS.join(';'))
    .split(';')
    .map((extension) => extension.trim().toUpperCase())
    .filter(Boolean);
  const hasDirectory = command.includes('\\') || command.includes('/');
  const bases = hasDirectory ? [command] : pathEntries.map((directory) => windowsPath.join(directory, command));
  const extensions = windowsPath.extname(command) ? [''] : pathExtensions;

  for (const base of bases) {
    for (const extension of extensions) {
      const candidate = `${base}${extension}`;
      // Candidates are assembled from PATHEXT, which is upper-cased by convention
      // (".EXE"), while the file on disk is usually "git.exe". existsSync matches
      // case-insensitively, so a match here would otherwise be handed to spawn with
      // the wrong casing — which fails with ENOENT under Git Bash / MSYS. Canonicalize
      // to the real on-disk path so spawn receives the name that actually exists.
      if (fileExists(candidate)) {
        try {
          return realPath(candidate);
        } catch {
          return candidate;
        }
      }
    }
  }
  return null;
}

/**
 * Resolve the shell binary and invocation flag used to run a user-authored
 * command *string* (as opposed to an `argv` array, which needs no shell at
 * all). POSIX always uses `sh -c`.
 *
 * `shellHint` couples this to an explicit `pwsh`/`cmd` per-platform command
 * variant (see `normalizeCommandEntry`): a command authored under the `cmd`
 * key is cmd.exe syntax and must run under `cmd.exe`, not whatever shell
 * auto-detection would otherwise pick, and likewise `pwsh` always runs under
 * PowerShell. It wins even over an explicit `configuredShell`, since a
 * mismatched configured shell would just fail to parse the authored syntax.
 *
 * Without a hint, Windows first looks for `sh` (Git Bash / MSYS on `PATH`)
 * so legacy POSIX command strings keep working unchanged, as they did before
 * native PowerShell support existed; only when no `sh` is present does it
 * fall back to PowerShell 7+ (`pwsh`), and then the Windows PowerShell that
 * ships with every supported Windows release. An explicit `configuredShell`
 * (`config.shell`) always wins over that auto-detection.
 */
export function resolveShell(options = {}) {
  const {
    platform = process.platform,
    env = process.env,
    configuredShell = null,
    shellHint = null,
    resolveExecutable = resolveWindowsExecutable,
  } = options;
  if (platform !== 'win32') {
    return { bin: configuredShell || 'sh', flag: '-c' };
  }
  if (shellHint === 'cmd') {
    return { bin: environmentValue(env, 'ComSpec') || 'cmd.exe', flag: ['/d', '/s', '/c'] };
  }
  if (shellHint === 'pwsh') {
    return resolveExecutable('pwsh', env)
      ? { bin: 'pwsh', flag: '-Command' }
      : { bin: 'powershell.exe', flag: '-Command' };
  }
  if (configuredShell) {
    const base = configuredShell
      .split(/[\\/]/)
      .pop()
      .replace(/\.exe$/i, '')
      .toLowerCase();
    if (base === 'cmd') return { bin: configuredShell, flag: ['/d', '/s', '/c'] };
    if (base === 'pwsh' || base === 'powershell') return { bin: configuredShell, flag: '-Command' };
    return { bin: configuredShell, flag: '-c' };
  }
  const sh = resolveExecutable('sh', env);
  if (sh) return { bin: sh, flag: '-c' };
  return resolveExecutable('pwsh', env)
    ? { bin: 'pwsh', flag: '-Command' }
    : { bin: 'powershell.exe', flag: '-Command' };
}

/**
 * Resolve a normalized command for direct execution or through its selected shell.
 * @param {import('./types.js').NormalizedCommand} normalized
 */
export function commandInvocation(normalized, configuredShell = null) {
  if (normalized.kind === 'argv') {
    return { command: normalized.argv[0], args: normalized.argv.slice(1) };
  }
  const shell = resolveShell({ configuredShell, shellHint: normalized.shellHint ?? null });
  const flag = Array.isArray(shell.flag) ? shell.flag : [shell.flag];
  return { command: shell.bin, args: [...flag, normalized.shellString] };
}

/**
 * Quote one argument the way Node/libuv does for CreateProcess (MSVCRT rules),
 * so a verbatim command line parses exactly as Node's default quoting would.
 */
export function quoteWindowsArgument(argument) {
  if (argument === '') return '""';
  if (!/[ \t"]/.test(argument)) return argument;
  if (!/["\\]/.test(argument)) return `"${argument}"`;
  let quoted = '"';
  let backslashes = 0;
  for (const character of argument) {
    if (character === '\\') {
      backslashes += 1;
    } else if (character === '"') {
      quoted += '\\'.repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      quoted += '\\'.repeat(backslashes) + character;
      backslashes = 0;
    }
  }
  return `${quoted}${'\\'.repeat(backslashes * 2)}"`;
}

export function windowsSpawnSpec(command, args, env, resolveExecutable = resolveWindowsExecutable) {
  const resolved = resolveExecutable(command, env) ?? command;
  const extension = windowsPath.extname(resolved).toLowerCase();
  if (extension === '.cmd' || extension === '.bat') {
    assertWindowsShimInvocationIsSafe(resolved, args);
    // `cmd /s /c` strips the first and last quote of its command line, so a
    // quoted shim path containing a space would be split at that space. Wrap
    // the whole quoted command in one more pair and pass it verbatim.
    return {
      command: environmentValue(env, 'ComSpec') ?? 'cmd.exe',
      args: ['/d', '/s', '/c', `"${[resolved, ...args].map(quoteWindowsArgument).join(' ')}"`],
      verbatim: true,
    };
  }
  if (extension === '.ps1') {
    assertWindowsShimInvocationIsSafe(resolved, args);
    return {
      command: environmentValue(env, 'SystemRoot')
        ? windowsPath.join(
            environmentValue(env, 'SystemRoot'),
            'System32',
            'WindowsPowerShell',
            'v1.0',
            'powershell.exe',
          )
        : 'powershell.exe',
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', resolved, ...args],
    };
  }
  return { command: resolved, args };
}

function clearActiveProcess(path) {
  if (!path) return;
  try {
    unlinkSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

/**
 * Run a command, capturing its output while optionally streaming it onward.
 *
 * Agent phases run for minutes at a time, so unlike a buffered helper this one
 * forwards each chunk to `onOutput` as it arrives — a run you cannot watch is a
 * run you cannot debug. `timeoutMs` exists because a silently hung agent is the
 * most common unattended failure and it burns tokens for as long as it hangs.
 */
export async function runCommand(command, args = [], options = {}) {
  const {
    cwd,
    env = process.env,
    timeoutMs,
    onOutput,
    input,
    activeProcessPath,
    container,
    platform = process.platform,
    spawnImpl = spawn,
    readProcessIdentity = processIdentity,
    resolveExecutable = resolveWindowsExecutable,
  } = /** @type {any} */ (options);
  return new Promise((resolve, reject) => {
    const spawnSpec =
      platform === 'win32' ? windowsSpawnSpec(command, args, env, resolveExecutable) : { command, args };
    const recordProcess = (pid) => {
      if (!activeProcessPath) return;
      const temporary = `${activeProcessPath}.tmp`;
      writeFileSync(
        temporary,
        `${JSON.stringify({
          pid,
          // Keep an explicit null when the probe fails so readers can protect
          // the live command without authorizing a signal to its PID or group.
          ...(pid ? { processIdentity: readProcessIdentity(pid) } : {}),
          ...(platform !== 'win32' ? { processGroupId: pid } : {}),
          ...(container ? { container } : {}),
        })}\n`,
      );
      renameSync(temporary, activeProcessPath);
    };
    if (container) recordProcess(undefined);
    const child = spawnImpl(spawnSpec.command, spawnSpec.args, {
      cwd,
      env,
      detached: platform !== 'win32',
      ...(platform === 'win32' ? { windowsVerbatimArguments: spawnSpec.verbatim === true } : {}),
    });
    try {
      recordProcess(child.pid);
    } catch (error) {
      child.on('error', () => {});
      if (!signalProcessGroup(child.pid, 'SIGKILL', { platform, spawnImpl })) child.kill('SIGKILL');
      reject(error);
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timeoutError = (cause) => {
      const error = new Error(`Command timed out after ${timeoutMs}ms: ${command} ${args.join(' ')}`, { cause });
      error.code = 'ETIMEDOUT';
      return decorate(error);
    };

    const timer = timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          const killDirectChild = () => {
            try {
              if (child.kill('SIGKILL') === false) reject(timeoutError());
            } catch (error) {
              reject(timeoutError(error));
            }
          };
          if (
            !signalProcessGroup(child.pid, 'SIGKILL', {
              platform,
              spawnImpl,
              onFailure: killDirectChild,
            })
          )
            killDirectChild();
        }, timeoutMs)
      : null;

    const collect = (stream, name) => {
      const decoder = new StringDecoder('utf8');
      const append = (text) => {
        if (!text) return;
        if (name === 'stdout') stdout += text;
        else stderr += text;
        onOutput?.(text, name);
      };
      stream.on('data', (chunk) => append(decoder.write(chunk)));
      return () => append(decoder.end());
    };
    const flushStdout = collect(child.stdout, 'stdout');
    const flushStderr = collect(child.stderr, 'stderr');

    const decorate = (error) => {
      if (timer) clearTimeout(timer);
      if (!container) clearActiveProcess(activeProcessPath);
      error.command = [command, ...args].join(' ');
      error.stdout = stdout;
      error.stderr = stderr;
      error.output = [stdout, stderr].filter(Boolean).join('\n');
      error.timedOut = timedOut;
      return error;
    };

    child.on('error', (error) => reject(decorate(error)));
    child.on('close', (code, signal) => {
      flushStdout();
      flushStderr();
      if (timer) clearTimeout(timer);
      if (!container) clearActiveProcess(activeProcessPath);
      if (timedOut) {
        return reject(timeoutError());
      }
      if (code === 0) return resolve({ stdout, stderr, code });
      const error = decorate(new Error(`Command failed: ${command} ${args.join(' ')}${stderr ? `\n${stderr}` : ''}`));
      error.code = code;
      error.signal = signal;
      return reject(error);
    });

    child.stdin.on('error', (error) => {
      // Windows pipes can report EOF when the child closes stdin early.
      if (error.code === 'EPIPE' || error.code === 'EOF' || error.code === 'ERR_STREAM_DESTROYED') return;
      reject(decorate(error));
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}
