// Install report schema v1: create, finalize, redact, write.
import crypto from 'node:crypto';
import { atomicWrite } from './fsx.mjs';
import { normalizeTildes, home as resolveHome } from './paths.mjs';
import { SECRET_PATTERNS, secretLiteralScan } from './secrets.mjs';

/**
 * Stable, non-reversible fingerprint of an absolute path. Reports must not
 * contain the username, but rollback still needs to prove it targets the same
 * config dir, so the report stores this hash instead of the path.
 */
export function pathFingerprint(p, platform = process.platform) {
  const norm = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const folded = platform === 'win32' ? norm.toLowerCase() : norm;
  return crypto.createHash('sha256').update(folded).digest('hex');
}

export const REPORT_SCHEMA = 1;
export const STEP_STATUSES = ['pending', 'running', 'ok', 'skipped', 'failed', 'would-do', 'blocked'];

function platformInfo(os, node) {
  const platform =
    typeof os === 'string'
      ? os
      : os && typeof os.platform === 'function'
        ? os.platform()
        : process.platform;
  const arch =
    os && typeof os === 'object' && typeof os.arch === 'function' ? os.arch() : process.arch;
  const nodeVersion = typeof node === 'string' ? node : node && node.version ? node.version : process.version;
  return { os: platform, arch, node: nodeVersion };
}

/**
 * Create an empty report. Note: no user/username field is ever recorded.
 * Absolute paths are tilde-normalized with the effective home so the report
 * never carries a username.
 *   createReport({ mode, targetHome, targetConfigDir, homePath, os, node })
 */
export function createReport(opts = {}) {
  const mode = opts.mode || 'dry-run';
  if (!['dry-run', 'install', 'rollback', 'verify'].includes(mode)) {
    throw new Error(`createReport: invalid mode '${mode}'`);
  }
  const base = opts.homePath || resolveHome();
  return {
    schema: REPORT_SCHEMA,
    mode,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    targetHome: opts.targetHome ? normalizeTildes(opts.targetHome, base) : null,
    targetConfigDir: opts.targetConfigDir ? normalizeTildes(opts.targetConfigDir, base) : null,
    targetConfigHash: opts.targetConfigDir ? pathFingerprint(opts.targetConfigDir, opts.platform) : null,
    platform: platformInfo(opts.os, opts.node),
    steps: [],
    summary: { ok: 0, skipped: 0, failed: 0, blocked: 0, wrote: 0, wouldWrote: 0, backedUp: 0 },
    secretScan: { patterns: SECRET_PATTERNS.length, hits: 0 },
    backups: [],
  };
}

/** Append a step and return it. */
export function addStep(report, step = {}) {
  const item = {
    id: step.id,
    title: step.title || step.id,
    status: STEP_STATUSES.includes(step.status) ? step.status : 'pending',
    explain: step.explain || '',
    readOnly: Boolean(step.readOnly),
    fatal: Boolean(step.fatal),
    actions: [],
    checks: [],
  };
  report.steps.push(item);
  return item;
}

/** Append an action to a step. */
export function addAction(step, action = {}) {
  const item = {
    type: action.type,
    path: action.path ?? null,
    status: action.status || 'pending',
    sha256: action.sha256 ?? null,
    sha256Before: action.sha256Before ?? null,
    backupPath: action.backupPath ?? null,
    detail: action.detail ?? null,
  };
  step.actions.push(item);
  return item;
}

/** Append a check to a step. */
export function addCheck(step, check = {}) {
  const item = {
    name: check.name,
    command: check.command ?? null,
    exitCode: check.exitCode ?? null,
    status: check.status || 'pending',
    reason: check.reason ?? null,
    outputHead: check.outputHead ?? null,
  };
  step.checks.push(item);
  return item;
}

/** Record a backup entry (also mirrored on the write action by callers). */
export function addBackup(report, backup = {}) {
  const item = {
    path: backup.path,
    backupPath: backup.backupPath,
    sha256Before: backup.sha256Before ?? null,
    created: Boolean(backup.created),
  };
  report.backups.push(item);
  return item;
}

function countActions(report) {
  let wrote = 0;
  let wouldWrote = 0;
  let backedUp = 0;
  for (const step of report.steps) {
    for (const action of step.actions || []) {
      if (action.type !== 'write') continue;
      if (action.status === 'ok') {
        wrote += 1;
        if (action.backupPath) backedUp += 1;
      } else if (action.status === 'would-do') {
        wouldWrote += 1;
      }
    }
  }
  return { wrote, wouldWrote, backedUp };
}

/**
 * Warnings are non-fatal problems: failed checks (provider probes, verify
 * checks, ...) plus failed steps that are not fatal. They never change the
 * exit code; a fatal failed step or any blocked step does.
 */
export function warningCount(report) {
  let warnings = 0;
  for (const step of (report && report.steps) || []) {
    if (step.status === 'failed' && !step.fatal) warnings += 1;
    for (const check of step.checks || []) {
      if (check.status === 'fail') warnings += 1;
    }
  }
  return warnings;
}

/** Set finishedAt and recompute the summary + secret scan counters. */
export function finalizeReport(report) {
  report.finishedAt = new Date().toISOString();
  const counts = { ok: 0, skipped: 0, failed: 0, blocked: 0 };
  let fatal = 0;
  for (const step of report.steps) {
    if (step.status === 'ok') counts.ok += 1;
    else if (step.status === 'skipped') counts.skipped += 1;
    else if (step.status === 'failed') {
      counts.failed += 1;
      if (step.fatal) fatal += 1;
    } else if (step.status === 'blocked') counts.blocked += 1;
  }
  const { wrote, wouldWrote, backedUp } = countActions(report);
  report.summary = { ...counts, fatal, warnings: warningCount(report), wrote, wouldWrote, backedUp };
  const probe = { ...report, secretScan: undefined };
  const hits = secretLiteralScan(JSON.stringify(probe));
  report.secretScan = { patterns: SECRET_PATTERNS.length, hits: hits.length };
  return report;
}

function redactString(text) {
  const hits = secretLiteralScan(text);
  if (hits.length === 0) return text;
  let out = text;
  // Replace from the end so earlier offsets stay valid.
  for (const hit of [...hits].sort((a, b) => b.index - a.index)) {
    out = out.slice(0, hit.index) + '[REDACTED]' + out.slice(hit.index + hit.length);
  }
  return out;
}

/**
 * Deep-copy a report with every secret-looking token replaced by [REDACTED].
 * Placeholders such as {{SECRET:x}} are left alone.
 */
export function redactReport(report) {
  const walk = (value) => {
    if (typeof value === 'string') return redactString(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(value)) out[k] = walk(v);
      return out;
    }
    return value;
  };
  return walk(report);
}

/**
 * Replace the effective home directory (in any slash form) with '~' inside
 * every string of a report, so no username is ever written to disk. The real
 * OS home is included as well: a --home sandbox lives under it, and the longer
 * sandbox prefix wins the replacement.
 */
export function normalizeReportPaths(value, homePath = resolveHome()) {
  const bases = [...new Set([homePath, resolveHome()].filter(Boolean))];
  const variants = [
    ...new Set(bases.flatMap((b) => [b, b.replace(/\\/g, '/'), b.replace(/\//g, '\\')])),
  ].sort((a, b) => b.length - a.length);
  const walk = (v) => {
    if (typeof v === 'string') {
      let s = v;
      for (const variant of variants) {
        const escaped = variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        s = s.replace(new RegExp(escaped, 'gi'), '~');
      }
      if (s.includes('~')) s = s.replace(/\\/g, '/');
      return s;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const out = {};
      for (const [k, val] of Object.entries(v)) out[k] = walk(val);
      return out;
    }
    return v;
  };
  return walk(value);
}

/** Redact + tilde-normalize, then write the report atomically as JSON. */
export function writeReport(file, report, opts = {}) {
  const normalized = normalizeReportPaths(report, opts.homePath || resolveHome());
  const safe = redactReport(normalized);
  atomicWrite(file, JSON.stringify(safe, null, 2) + '\n');
  return file;
}
