import { execFile } from 'node:child_process';

/**
 * Run a process and never throw. Resolves with a result object, because the
 * callers (kubectl, powershell) all need to degrade gracefully.
 */
export function run(cmd, args, { timeout = 10000, maxBuffer = 16 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, windowsHide: true, maxBuffer }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: stdout ? stdout.toString() : '',
        stderr: stderr ? stderr.toString().trim() : '',
        error: err ? (stderr ? stderr.toString().trim() : err.message) : null,
      });
    });
  });
}
