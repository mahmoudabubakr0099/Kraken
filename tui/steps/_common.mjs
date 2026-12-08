// Shared helpers for installer steps.
//
// A step module exports { id, num, title, explain, plan(ctx), apply(ctx) }.
// plan() records what WOULD happen (no writes); apply() performs it. Both use
// the helpers here so the report shape is identical in dry-run and install.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { backupFile, atomicWrite, isFile, setRestricted } from '../core/fsx.mjs';
import { addAction, addBackup, addCheck } from '../core/report.mjs';
import { run } from '../core/exec.mjs';

/** sha256 hex of a string or Buffer. */
export function hashContent(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

/** First line(s) of command output, bounded, for the report. */
export function outputHead(text, max = 240) {
  const oneLine = String(text ?? '')
    .replace(/\r/g, '')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .slice(0, 3)
    .join(' | ');
  return oneLine.length > max ? `${oneLine.slice(0, max)}...` : oneLine;
}

/** Remove every known secret value from text before it can reach a report. */
export function scrubSecrets(text, ctx) {
  let out = String(text ?? '');
  const values = ctx && ctx.secretValues ? [...ctx.secretValues.values()] : [];
  for (const value of values) {
    if (typeof value === 'string' && value.length >= 4) out = out.split(value).join('[REDACTED]');
  }
  return out;
}

/** Record a check with a bounded, secret-free output head. */
export function recordCheck(ctx, step, check = {}) {
  return addCheck(step, {
    name: check.name,
    command: check.command ?? null,
    exitCode: check.exitCode ?? null,
    status: check.status || 'pending',
    reason: check.reason ? scrubSecrets(check.reason, ctx) : null,
    outputHead: check.outputHead ? scrubSecrets(outputHead(check.outputHead), ctx) : null,
  });
}

/** Run a command with installer defaults (timeout, redaction, env). */
export function runCmd(ctx, cmd, args = [], opts = {}) {
  const redactValues = [...(ctx.secretValues ? ctx.secretValues.values() : [])];
  // Windows ships opencode/npm as .cmd shims, which CreateProcess cannot run
  // directly; route only those through cmd.exe. Real executables (node, py,
  // python, hermes, ...) are spawned directly so arguments are never re-parsed
  // by the shell.
  const platform = ctx.platform || process.platform;
  const shims = new Set(['opencode', 'npm', 'npx', 'yarn', 'pnpm']);
  const needsShell = platform === 'win32' && shims.has(cmd) && !/\.(exe|com)$/i.test(cmd);
  const realCmd = needsShell ? opts.comspec || process.env.ComSpec || 'cmd.exe' : cmd;
  const realArgs = needsShell ? ['/d', '/s', '/c', [cmd, ...args].join(' ')] : args;
  return run(realCmd, realArgs, {
    cwd: opts.cwd ?? ctx.repoRoot,
    env: { ...process.env, ...(opts.env || {}) },
    timeoutMs: opts.timeoutMs ?? 20000,
    input: opts.input,
    redactValues,
    maxOutput: opts.maxOutput ?? 8000,
  });
}

/** Detect a CLI: { found, exitCode, version, result }. */
export function detectCli(ctx, cmd, args = ['--version'], opts = {}) {
  const result = runCmd(ctx, cmd, args, opts);
  return {
    found: result.exitCode === 0,
    exitCode: result.exitCode,
    version: (result.stdout || '').trim().split(/\r?\n/)[0] || '',
    result,
  };
}

/**
 * Template variables shared by every rendered file.
 * PYTHON_EXE_WIN keeps the "-3" launcher contract: py.exe accepts -3,
 * python.exe does not, so callers that use it must also drop the -3 argument.
 */
export function renderVars(ctx) {
  const python = (ctx.detect && ctx.detect.python) || {};
  return {
    HOME: ctx.home,
    CONFIG_DIR: ctx.configDir,
    NODE_EXE: process.execPath,
    PYTHON_EXE: python.exe || 'python',
    PYTHON_EXE_WIN: python.launcher || python.exe || 'python',
    CHANNEL_ID: ctx.channelId,
  };
}

/** Secret values by template id (never logged). */
export function secretVars(ctx) {
  const out = {};
  if (ctx.secretValues) {
    for (const [name, value] of ctx.secretValues.entries()) out[name] = value;
  }
  return out;
}

/**
 * Write a managed file: skip byte-identical files (idempotent), back up a
 * differing file as <file>.bak-<UTC>, write atomically. In dry-run only an
 * action is recorded. Returns { status, changed, backupPath, sha256 }.
 */
export function writeManaged(ctx, step, absPath, content, opts = {}) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  const sha = hashContent(buf);
  const exists = isFile(absPath);
  const existing = exists ? fs.readFileSync(absPath) : null;
  if (existing && existing.equals(buf)) {
    addAction(step, { type: 'write', path: absPath, status: 'skipped', sha256: sha, detail: 'identical' });
    return { status: 'skipped', changed: false, backupPath: null, sha256: sha };
  }
  if (ctx.dryRun) {
    addAction(step, {
      type: 'write',
      path: absPath,
      status: 'would-do',
      sha256: sha,
      detail: exists ? 'would replace' : 'would create',
    });
    return { status: 'would-do', changed: true, backupPath: null, sha256: sha };
  }
  let backupPath = null;
  let sha256Before = null;
  if (existing) {
    sha256Before = hashContent(existing);
    backupPath = backupFile(absPath, opts.timestamp || new Date());
    addBackup(ctx.report, { path: absPath, backupPath, sha256Before, created: true });
  }
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  atomicWrite(absPath, buf, { mode: opts.mode ?? 0o644 });
  let restricted = null;
  if (opts.restrict) restricted = setRestricted(absPath, ctx.restrictOpts || {});
  addAction(step, {
    type: 'write',
    path: absPath,
    status: 'ok',
    sha256: sha,
    sha256Before,
    backupPath,
    detail: restricted ? `restricted: ${restricted.ok}` : null,
  });
  return { status: 'ok', changed: true, backupPath, sha256: sha, restricted };
}

/** Record a non-write action (skip/install/probe) on a step. */
export function recordAction(step, action) {
  return addAction(step, action);
}

/** Derive a step status from the actions it recorded. */
export function statusFromActions(actions, fallback = 'ok') {
  const list = actions || [];
  if (list.some((a) => a.status === 'failed')) return 'failed';
  if (list.some((a) => a.status === 'would-do')) return 'would-do';
  if (list.length > 0 && list.every((a) => a.status === 'skipped')) return 'skipped';
  return fallback;
}
