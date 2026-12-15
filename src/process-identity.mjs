import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

let bootId;

// Darwin's proc_bsdinfo ends with two uint64_t fields for start seconds and microseconds.
const DARWIN_PROCESS_INFO_SIZE = 136;
const DARWIN_PROCESS_INFO_SCRIPT = `
  ObjC.import('Foundation');
  ObjC.bindFunction('proc_pidinfo', ['int', ['int', 'int', 'unsigned long long', 'void*', 'int']]);
  function run(argv) {
    const size = ${DARWIN_PROCESS_INFO_SIZE};
    const info = $.NSMutableData.dataWithLength(size);
    const PROC_PIDTBSDINFO = 3;
    if ($.proc_pidinfo(Number(argv[0]), PROC_PIDTBSDINFO, 0, info.mutableBytes, size) !== size) return '';
    return ObjC.unwrap(info.base64EncodedStringWithOptions(0));
  }
`;

/** @param {number} pid */
export function processIdentity(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === 'linux') {
      bootId ??= readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      // comm can contain whitespace and closing parentheses. The suffix starts at field 3.
      const start = stat
        .slice(stat.lastIndexOf(')') + 1)
        .trim()
        .split(/\s+/)[19];
      return bootId && /^\d+$/.test(start) ? `linux:${bootId}:${start}` : null;
    }
    // A cold PowerShell start alone can pass 5 s on a loaded Windows host.
    const timeout = process.platform === 'win32' ? 20_000 : 5000;
    const options = { encoding: /** @type {const} */ ('utf8'), timeout, windowsHide: true };
    if (process.platform === 'darwin') {
      const encoded = execFileSync(
        '/usr/bin/osascript',
        ['-l', 'JavaScript', '-e', DARWIN_PROCESS_INFO_SCRIPT, String(pid)],
        options,
      ).trim();
      const info = Buffer.from(encoded, 'base64');
      if (info.length !== DARWIN_PROCESS_INFO_SIZE) return null;
      const seconds = info.readBigUInt64LE(120);
      const microseconds = info.readBigUInt64LE(128);
      return seconds > 0n && microseconds < 1_000_000n ? `darwin-start:${seconds}:${microseconds}` : null;
    }
    if (process.platform === 'win32') {
      const exe = join(
        process.env.SystemRoot ?? 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      );
      const start = execFileSync(
        exe,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`,
        ],
        options,
      ).trim();
      return /^\d+$/.test(start) ? `win32:${start}` : null;
    }
  } catch {
    // The process can exit before its start time is read.
  }
  return null;
}
