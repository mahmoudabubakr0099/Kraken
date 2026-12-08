// Bounded child-process execution with output scrubbing.
import { spawnSync } from 'node:child_process';

function scrub(text, values) {
  let out = String(text ?? '');
  if (!Array.isArray(values)) return out;
  for (const value of values) {
    if (typeof value !== 'string' || value.length < 4) continue;
    out = out.split(value).join('[REDACTED]');
  }
  return out;
}

function headTail(text, max) {
  if (!max || text.length <= max) return text;
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n... [truncated ${text.length - max} chars] ...\n${text.slice(-half)}`;
}

/**
 * Run a command with a timeout and captured output.
 *   run(cmd, args, { cwd, env, timeoutMs, input, redactValues, maxOutput })
 * Returns { command, exitCode, stdout, stderr, timedOut, signal, error }.
 * Values listed in redactValues (secrets) are removed from command and output.
 */
export function run(cmd, args = [], opts = {}) {
  if (typeof cmd !== 'string' || cmd.length === 0) throw new Error('run: cmd is required');
  if (!Array.isArray(args)) throw new Error('run: args must be an array');
  const redactValues = opts.redactValues || [];
  const maxOutput = opts.maxOutput ?? 20000;
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    input: opts.input,
    timeout: opts.timeoutMs,
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
    maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024,
  });
  const timedOut = Boolean(res.error && (res.error.code === 'ETIMEDOUT' || /timed?\s*out/i.test(res.error.message || '')));
  const rawCommand = [cmd, ...args].join(' ');
  return {
    command: scrub(rawCommand, redactValues),
    exitCode: typeof res.status === 'number' ? res.status : null,
    stdout: headTail(scrub(res.stdout, redactValues), maxOutput),
    stderr: headTail(scrub(res.stderr, redactValues), maxOutput),
    timedOut,
    signal: res.signal || null,
    error: res.error ? scrub(res.error.message, redactValues) : null,
  };
}
