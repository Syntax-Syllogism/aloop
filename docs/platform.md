---
title: Platform support
description: Supported host environments and platform-specific command and terminal behavior.
---

# Platform support

aloop runs directly on Linux and macOS. Windows is fully supported in two modes: from Git Bash (with a POSIX `sh`), or natively under PowerShell with no POSIX shell on `PATH`. WSL works through its Linux environment.

## Windows: Git Bash mode

Install Git for Windows, make sure its `sh.exe` is on `PATH`, and start aloop from a Git Bash terminal. Use `--yes` for unattended runs or when there's no interactive console.

A plain command string in `gate`, `setup`, or `phase.commands` runs through `sh -c`, as on POSIX:

```js
export default {
  setup: ['npm ci'],
  gate: ['npm test'],
};
```

## Windows: native PowerShell mode

If no Git Bash or other POSIX shell is on `PATH`, aloop runs setup and gate commands under PowerShell 7+ (`pwsh`). It falls back to Windows PowerShell (`powershell.exe`) if `pwsh` isn't installed. To override the detected shell, set `shell` in the config, for example `shell: 'cmd.exe'`.

A plain POSIX command string often won't work here. `&&` with `$VAR`, `[[ ]]`, `2>&1`, single-quote rules, and `foo=bar cmd` env prefixes all behave differently or fail in PowerShell. Two structured forms let one config target both POSIX and native Windows:

- **`{ argv: [...] }`** runs the argv directly, with no shell. It's portable by design, but can't express pipes, `&&`, or redirection.
- **`{ posix, windows, pwsh, cmd }`** is a per-platform object. On Windows, aloop uses `windows` if present, then `pwsh`, then `cmd`. On POSIX it uses `posix`. If the variant for the current host is missing, config loading fails up front with an error naming the phase and command index, instead of failing mid-run.

```js
export default {
  setup: [{ argv: ['npm', 'ci'] }],
  gate: [{ posix: 'npm test 2>&1', windows: 'npm test *>&1' }],
};
```

Plain strings still work everywhere, including native Windows through the shell above, as long as the command is simple enough.

## Windows command execution

The command runner finds extensionless commands through the Windows `PATH` and `PATHEXT` variables, trying executables in path and extension order:

- `.exe` files run directly.
- `.cmd` and `.bat` shims run through `ComSpec`.
- `.ps1` scripts run through Windows PowerShell with a non-interactive profile and execution-policy bypass.

A `.cmd`/`.bat` shim runs through `cmd.exe`, whose command line is capped at
about 8191 characters and which mangles newlines and shell metacharacters
(`% ! & | < >`). A large agent prompt passed as a command-line argument through
such a shim therefore arrives truncated or garbled. The built-in Codex, Claude,
and Gemini adapters send their prompts on stdin (an adapter may return an
`input` string that the runner writes to the child's stdin) instead of on the
command line. The command runner rejects `.cmd`/`.bat` and `.ps1` shim invocations whose
resolved path or arguments contain a newline or shell metacharacter, or whose
command line approaches 8,000 characters, so
a future adapter cannot silently reintroduce this failure. `aloop doctor`
reports whether each Windows engine resolves to an executable, a cmd shim, or a
PowerShell shim; shim-backed engines continue to receive prompts over stdin.

This lets agent CLIs and the default shell work when their Windows launchers are on `PATH`.

`aloop agents install` and `aloop-eval agents install` run the pinned `skills` installer through `npx`. On Windows they locate npm's `npx-cli.js` beside the `npx` shim and run it with Node directly, so skill arguments and agent names never pass through `cmd.exe`. If `npx` is missing, setup fails before it touches `AGENTS.md`. Install Node.js with npm, then make sure `npx` is on `PATH`.

A `.cmd` or `.bat` shim runs through `cmd.exe`. That limits the command line to about 8191 characters and mangles newlines and metacharacters (`% ! & | < >`). A large prompt passed as an argument through such a shim arrives truncated or garbled. The Gemini adapter avoids this by sending its prompt on stdin instead. An adapter can return an `input` string, and the runner writes it to the child's stdin. Gemini's Windows launcher is a shim, so a prompt on the command line would be corrupted.

On timeout, aloop ends the Windows process tree with `taskkill /PID /T /F`. On POSIX it uses detached process groups and group signals. Either way, a timeout or cancellation cleans up child processes.

## Interactive confirmation

When aloop needs confirmation, it reads from standard input if that's a TTY. On Windows under Git Bash without a TTY, it falls back to the console input device (`CONIN$`). If no terminal can be opened, it reports an error and asks you to rerun with `--yes`.

Piped task input doesn't provide confirmation input. A piped run can stay interactive if Git Bash exposes its console, or it can run unattended with `--yes`:

```sh
some-task-source fetch 123 | aloop --task-file - --name my-spec --yes
```

## Process identity

Run locks and active-command records store the OS start identity of their process, so a reused PID isn't mistaken for a live aloop process. aloop reads it per platform:

- Linux: the kernel boot ID from `/proc/sys/kernel/random/boot_id` and the process start time from `/proc/<pid>/stat`.
- macOS: the kernel process start time in seconds and microseconds from `proc_pidinfo`, queried through the system `osascript` runtime.
- Windows: the process start time from `Get-Process` in PowerShell. Each read starts `powershell.exe`, so it costs more than on POSIX.

If aloop can't read its own identity when taking a new run lock, it warns once and writes the lock with `processIdentity: null`. While that process's PID exists, other runs still treat the lock as active, and `aloop cancel` refuses to signal it and keeps the lock. If the identity probe fails when a command starts, aloop protects the command while its PID or process group exists. Cancel requires a verifiable identity for that command. See [Concurrent-run protection](run-state.md#concurrent-run-protection).

## Verification

`test/platform.test.mjs` covers the platform seams, and `test/loop-config.test.mjs` covers the structured and per-platform command model. `.github/workflows/ci.yml` runs four jobs:

- `ci` runs on Linux, once on Node 22 and once on Node 24. It runs the type check, the full suite, the quarantined tests as a non-blocking step, and the scripted CLI scenarios (`node test/e2e/run.mjs --scenario all`). It doesn't run on Windows.
- `windows-native` runs under `pwsh`. It removes every `PATH` entry that contains `sh.exe`, asserts that `sh` is no longer resolvable, then runs the full suite, the quarantined tests as a non-blocking step, and the scripted CLI scenarios (`--scenario all`) with no POSIX shell on `PATH`. On GitHub-hosted runners the full suite runs two test files at a time (`--test-concurrency=2`). Self-hosted runners use Node's default. This is the only job that covers Windows. The scenario harness builds its `git.exe` and `gh.exe` stubs as executables on this path; see [Windows stubs](self-evidence.md#windows-stubs). When a scenario step fails, CI uploads its `--out` evidence directory along with the retained fixtures' CLI output and run state.
- `public-tree` runs `.github/scripts/check-public-tree.mjs` against the public release tree.
- `hermetic-linux` builds a small Alpine image with Git, sets `ALOOP_HERMETIC_RUNTIME=docker` and `ALOOP_HERMETIC_IMAGE`, and runs the "real hermetic runtime" test in `test/loop-hermetic.test.mjs`.

POSIX-only integration fixtures (bash-syntax gate and setup strings) run only in the Ubuntu full suite, because the Windows jobs run subsets.

macOS has no job in `ci.yml`, so pull requests don't exercise the `proc_pidinfo` probe. `.github/workflows/publish.yml` runs a `macos-check` job on pushes to `release`, only in the public `Syntax-Syllogism/aloop` repository, where hosted macOS minutes are free. It runs `test/run-read.test.mjs` and the `resume-after-kill` scenario. It is not listed in `needs` of the build or publish jobs, so a failure shows red without blocking a release.

### Running aloop's tests on native Windows

These commands are for working on aloop itself. Run them in PowerShell from a checkout where you've run `npm ci`. Call `npm.cmd` rather than `npm`: PowerShell can drop the `--` when `npm` resolves to `npm.ps1`.

For a quick diagnostic, run only the tests whose names match a pattern. This one checks how aloop finds Windows executables:

```powershell
npm.cmd test -- --test-name-pattern="Windows executable resolution"
```

It doesn't replace the full suite, which is still the gate:

```powershell
npm.cmd test
```

To reproduce the no-`sh` environment of the `windows-native` job, remove every `PATH` entry that contains `sh.exe` and put Git's `cmd` launcher first. This changes only the current PowerShell session:

```powershell
$env:PATH = (($env:PATH -split ';') | Where-Object {
  $_ -and -not (Test-Path (Join-Path $_ 'sh.exe'))
}) -join ';'
$gitLauncher = Join-Path $env:ProgramFiles 'Git\cmd'
if (Test-Path (Join-Path $gitLauncher 'git.exe')) { $env:PATH = "$gitLauncher;$env:PATH" }
if (Get-Command sh -ErrorAction SilentlyContinue) { throw 'sh is still on PATH' }
```

Then, in the same session, run the checks the job runs:

```powershell
npm.cmd run typecheck
npm.cmd test
node test/e2e/run.mjs --scenario all
```
