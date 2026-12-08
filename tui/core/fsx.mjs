// Filesystem helpers: hashing, tree copy, backups, atomic writes, ACLs.
// Pure Node stdlib, every function works against arbitrary temp directories.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

/** sha256 hex digest of a file. */
export function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// Manifest hashes must survive git's line-ending conversion: a file checked out
// as CRLF on Windows and LF in CI is the same file. Rollback proofs keep using
// sha256File (byte-exact); only the vendor manifest normalizes.
export function normalizeEol(buffer) {
  return Buffer.from(buffer.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');
}

export function sha256NormalizedFile(file) {
  return crypto.createHash('sha256').update(normalizeEol(fs.readFileSync(file))).digest('hex');
}

export function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

export function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

/**
 * Walk a directory and return relative file paths (posix separators, sorted).
 * opts.filter(relPath, absPath) -> boolean to prune entries.
 */
export function walkFiles(root, opts = {}) {
  const out = [];
  const filter = opts.filter;
  const visit = (dir, rel) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      const abs = path.join(dir, ent.name);
      const relPath = rel ? `${rel}/${ent.name}` : ent.name;
      if (filter && !filter(relPath, abs)) continue;
      if (ent.isDirectory()) visit(abs, relPath);
      else if (ent.isFile()) out.push(relPath);
    }
  };
  if (!isDir(root)) return out;
  visit(root, '');
  return out.sort();
}

/** Stable map { relPath: sha256 } for every file under root. */
export function sha256Tree(root) {
  const map = {};
  for (const rel of walkFiles(root)) map[rel] = sha256File(path.join(root, rel));
  return map;
}

/**
 * Recursively copy src into dst. Returns the list of copied relative paths.
 * opts.filter(relPath, absPath) -> boolean to skip entries.
 * Existing destination files are overwritten.
 */
export function copyTree(src, dst, opts = {}) {
  const copied = [];
  for (const rel of walkFiles(src, opts)) {
    const from = path.join(src, rel);
    const to = path.join(dst, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    copied.push(rel);
  }
  return copied;
}

/**
 * Backup a file to <path>.bak-YYYYMMDDTHHMMSSZ (UTC, filesystem safe).
 * Returns the backup path, or null when the file does not exist.
 */
export function backupFile(file, timestamp = new Date()) {
  if (!isFile(file)) return null;
  const d = timestamp instanceof Date ? timestamp : new Date(timestamp);
  if (Number.isNaN(d.getTime())) throw new Error('backupFile: invalid timestamp');
  const p2 = (n, w = 2) => String(n).padStart(w, '0');
  const stamp =
    `${d.getUTCFullYear()}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}` +
    `T${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}${p2(d.getUTCSeconds())}Z`;
  const backup = `${file}.bak-${stamp}`;
  fs.copyFileSync(file, backup);
  return backup;
}

/**
 * Write content atomically: temp file in the same directory, then rename.
 * opts.mode sets the file mode on posix (default 0o644).
 */
export function atomicWrite(file, content, opts = {}) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const mode = opts.mode ?? 0o644;
  try {
    fs.writeFileSync(tmp, content, { mode });
    fs.renameSync(tmp, file);
    return file;
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

/**
 * Restrict a file to the current user only.
 *   win32: icacls <file> /inheritance:r /grant:r "<USERNAME>:F"
 *   posix: chmod 600
 * Idempotent. NEVER throws: returns { ok, detail }.
 */
export function setRestricted(file, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const spawn = opts.spawn ?? spawnSync;
  try {
    if (platform === 'win32') {
      const user = env.USERNAME || env.USER;
      if (!user) return { ok: false, detail: 'USERNAME not set' };
      const res = spawn('icacls', [file, '/inheritance:r', '/grant:r', `${user}:F`], {
        encoding: 'utf8',
        windowsHide: true,
      });
      const detail = `${res.stdout || ''}${res.stderr || ''}`.trim().split(/\r?\n/).slice(-1)[0] || '';
      if (res.error) return { ok: false, detail: res.error.message };
      return { ok: res.status === 0, detail };
    }
    fs.chmodSync(file, 0o600);
    return { ok: true, detail: 'chmod 600' };
  } catch (err) {
    return { ok: false, detail: err.message };
  }
}
