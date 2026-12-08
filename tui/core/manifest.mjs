// Vendored-file manifest: build, verify, read/write.
import fs from 'node:fs';
import path from 'node:path';
import { walkFiles, sha256NormalizedFile } from './fsx.mjs';
import { normalizeTildes } from './paths.mjs';

/**
 * Build a manifest for a vendor tree.
 *   vendorRoot      directory containing the vendored files
 *   installRelFor   (file) -> path relative to the target config dir
 *   originFor       optional (file) -> absolute source path (tilde-normalized)
 * Entries are sorted by path and carry sha256 + size + mode.
 */
export function buildManifest(opts = {}) {
  const vendorRoot = opts.vendorRoot;
  if (!vendorRoot) throw new Error('buildManifest: vendorRoot is required');
  const installRelFor = opts.installRelFor || ((rel) => rel);
  const originFor = opts.originFor || null;
  const entries = [];
  for (const rel of walkFiles(vendorRoot)) {
    const abs = path.join(vendorRoot, rel);
    const stat = fs.statSync(abs);
    const originAbs = originFor ? originFor(rel) : abs;
    entries.push({
      path: rel,
      installPath: installRelFor(rel),
      origin: normalizeTildes(originAbs),
      sha256: sha256NormalizedFile(abs),
      size: stat.size,
      mode: (stat.mode & 0o777).toString(8).padStart(3, '0'),
    });
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    schema: 1,
    generatedAt: new Date().toISOString(),
    algorithm: 'sha256',
    entries,
  };
}

/**
 * Re-hash every manifest entry against the vendor tree.
 * Returns { ok, checked, drift: [{path, expected, actual}], missing: [path] }.
 */
export function verifyManifest(manifest, vendorRoot) {
  if (!manifest || !Array.isArray(manifest.entries)) throw new Error('verifyManifest: invalid manifest');
  if (!vendorRoot) throw new Error('verifyManifest: vendorRoot is required');
  const drift = [];
  const missing = [];
  let checked = 0;
  for (const entry of manifest.entries) {
    const abs = path.join(vendorRoot, entry.path);
    if (!fs.existsSync(abs)) {
      missing.push(entry.path);
      continue;
    }
    checked += 1;
    const actual = sha256NormalizedFile(abs);
    if (actual !== entry.sha256) drift.push({ path: entry.path, expected: entry.sha256, actual });
  }
  return { ok: drift.length === 0 && missing.length === 0, checked, drift, missing };
}

export function writeManifest(file, manifest) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n');
  return file;
}

export function readManifest(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
