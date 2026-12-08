// Step 1 - preflight: detect the environment, write nothing.
import fs from 'node:fs';
import path from 'node:path';
import { runCmd, recordCheck } from './_common.mjs';

export const id = 'preflight';
export const num = 1;
export const title = 'Preflight';
export const explain = 'Check OS, Node, npm, Python, OpenCode, Hermes and free disk before touching anything.';
export const readOnly = true;
export const fatalOnError = true;

const MIN_NODE_MAJOR = 20;
const MIN_FREE_BYTES = 200 * 1024 * 1024;

function nearestExisting(p) {
  let dir = p || process.cwd();
  for (;;) {
    if (fs.existsSync(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return dir;
    dir = parent;
  }
}

function detectPython(ctx) {
  const win = ctx.platform === 'win32';
  const candidates = win
    ? [
        { cmd: 'py', args: ['-3'], probe: ['-c', 'import sys; print(sys.executable)'] },
        { cmd: 'python', args: [], probe: ['-c', 'import sys; print(sys.executable)'] },
      ]
    : [
        { cmd: 'python3', args: [], probe: ['-c', 'import sys; print(sys.executable)'] },
        { cmd: 'python', args: [], probe: ['-c', 'import sys; print(sys.executable)'] },
      ];
  for (const candidate of candidates) {
    const res = runCmd(ctx, candidate.cmd, [...candidate.args, ...candidate.probe], { timeoutMs: 15000 });
    if (res.exitCode === 0 && res.stdout.trim()) {
      const exe = res.stdout.trim().split(/\r?\n/)[0];
      return {
        exe,
        // py.exe accepts the "-3" selector; python.exe does not.
        launcher: candidate.cmd === 'py' ? 'py' : exe,
        hasPyLauncher: candidate.cmd === 'py',
        argsPrefix: candidate.cmd === 'py' ? ['-3'] : [],
        version: runCmd(ctx, candidate.cmd, [...candidate.args, '--version'], { timeoutMs: 15000 }).stdout.trim(),
        command: [candidate.cmd, ...candidate.args].join(' '),
      };
    }
  }
  return null;
}

/** Shared detection used by plan() and apply(); read-only. */
export function detect(ctx) {
  const d = (ctx.detect = ctx.detect || {});
  const checks = [];
  const push = (check) => {
    checks.push(check);
    return check;
  };

  const supported = ['win32', 'darwin', 'linux'].includes(ctx.platform);
  push({
    name: 'os/arch',
    command: 'platform/arch',
    exitCode: 0,
    status: supported ? 'pass' : 'fail',
    reason: supported ? null : `unsupported platform: ${ctx.platform}`,
    outputHead: `${ctx.platform}/${process.arch}`,
  });

  const nodeVersion = process.version;
  const nodeMajor = Number(nodeVersion.replace(/^v/, '').split('.')[0]);
  push({
    name: 'node',
    command: 'node --version',
    exitCode: 0,
    status: nodeMajor >= MIN_NODE_MAJOR ? 'pass' : 'fail',
    reason: nodeMajor >= MIN_NODE_MAJOR ? null : `Node >= ${MIN_NODE_MAJOR} required, found ${nodeVersion}`,
    outputHead: nodeVersion,
  });

  const npm = runCmd(ctx, 'npm', ['--version'], { timeoutMs: 20000 });
  push({
    name: 'npm',
    command: 'npm --version',
    exitCode: npm.exitCode,
    status: npm.exitCode === 0 ? 'pass' : 'skip',
    reason: npm.exitCode === 0 ? null : 'npm not found (only needed to install OpenCode)',
    outputHead: npm.stdout || npm.stderr,
  });

  const python = detectPython(ctx);
  d.python = python;
  push({
    name: 'python',
    command: python ? python.command : 'python --version',
    exitCode: python ? 0 : 1,
    status: python ? 'pass' : 'skip',
    reason: python ? null : 'Python not found (Python-based MCP servers will be skipped)',
    outputHead: python ? python.version || python.exe : 'not found',
  });

  const opencode = runCmd(ctx, 'opencode', ['--version'], { timeoutMs: 20000 });
  d.opencode = opencode;
  push({
    name: 'opencode',
    command: 'opencode --version',
    exitCode: opencode.exitCode,
    status: opencode.exitCode === 0 ? 'pass' : 'skip',
    reason: opencode.exitCode === 0 ? null : 'opencode not found on PATH',
    outputHead: opencode.stdout || opencode.stderr,
  });

  const hermes = runCmd(ctx, 'hermes', ['--version'], { timeoutMs: 20000 });
  d.hermes = hermes;
  push({
    name: 'hermes',
    command: 'hermes --version',
    exitCode: hermes.exitCode,
    status: hermes.exitCode === 0 ? 'pass' : 'skip',
    reason: hermes.exitCode === 0 ? null : 'hermes not found on PATH',
    outputHead: hermes.stdout || hermes.stderr,
  });

  let free = null;
  try {
    const stat = fs.statfsSync(nearestExisting(ctx.configDir));
    free = Number(stat.bavail) * Number(stat.bsize);
  } catch (err) {
    free = null;
  }
  push({
    name: 'disk',
    command: 'fs.statfsSync(configDir ancestor)',
    exitCode: free === null ? 1 : 0,
    status: free !== null && free >= MIN_FREE_BYTES ? 'pass' : free === null ? 'skip' : 'fail',
    reason:
      free === null
        ? 'free space unknown'
        : free >= MIN_FREE_BYTES
          ? null
          : `only ${(free / 1024 / 1024).toFixed(0)} MB free, need ${MIN_FREE_BYTES / 1024 / 1024} MB`,
    outputHead: free === null ? 'unknown' : `${(free / 1024 / 1024 / 1024).toFixed(1)} GB free`,
  });

  const hardFail = checks.some((c) => c.status === 'fail');
  return { checks, hardFail };
}

function record(ctx, step, detection) {
  for (const check of detection.checks) recordCheck(ctx, step, check);
  return detection.hardFail ? 'failed' : 'ok';
}

function firstLine(text) {
  return String(text || '').trim().split(/\r?\n/)[0] || '';
}

/** One-line detection outcome for the step reason (never a secret). */
function summary(ctx) {
  const parts = [`node ${process.version}`];
  const opencode = ctx.detect.opencode;
  parts.push(opencode && opencode.exitCode === 0 ? firstLine(opencode.stdout) || 'opencode present' : 'opencode missing');
  const hermes = ctx.detect.hermes;
  parts.push(hermes && hermes.exitCode === 0 ? firstLine(hermes.stdout) : 'hermes missing');
  const python = ctx.detect.python;
  parts.push(python ? python.version || `python ${python.exe}` : 'python missing');
  // The orchestrator prefixes read-only steps with 'read-only: ' in dry-run.
  return parts.join(', ');
}

export async function plan(ctx) {
  const detection = detect(ctx);
  return {
    status: record(ctx, ctx.step, detection),
    reason: summary(ctx),
    readOnly: true,
    fatal: detection.hardFail,
  };
}

export async function apply(ctx) {
  const detection = detect(ctx);
  return {
    status: record(ctx, ctx.step, detection),
    reason: summary(ctx),
    readOnly: true,
    fatal: detection.hardFail,
  };
}
