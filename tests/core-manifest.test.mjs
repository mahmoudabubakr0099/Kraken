import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildManifest,
  verifyManifest,
  writeManifest,
  readManifest,
} from '../tui/core/manifest.mjs';
import { sha256NormalizedFile } from '../tui/core/fsx.mjs';

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kraken-manifest-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeVendor(dir) {
  const root = path.join(dir, 'vendor');
  fs.mkdirSync(path.join(root, 'plugins'), { recursive: true });
  fs.mkdirSync(path.join(root, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(root, 'plugins', 'ledger.js'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(root, 'agents', 'build.md'), '# build\n');
  return root;
}

test('buildManifest records sorted entries with sha256, size, mode and tilde origin', (t) => {
  const dir = sandbox(t);
  const vendorRoot = makeVendor(dir);
  const manifest = buildManifest({
    vendorRoot,
    installRelFor: (rel) => `cfg/${rel}`,
    originFor: (rel) => path.join(os.homedir(), '.config', 'opencode', rel),
  });
  assert.equal(manifest.schema, 1);
  assert.equal(manifest.algorithm, 'sha256');
  assert.deepEqual(manifest.entries.map((e) => e.path), ['agents/build.md', 'plugins/ledger.js']);
  const entry = manifest.entries[1];
  assert.equal(entry.installPath, 'cfg/plugins/ledger.js');
  assert.equal(entry.sha256, sha256NormalizedFile(path.join(vendorRoot, 'plugins', 'ledger.js')));
  assert.equal(entry.size, fs.statSync(path.join(vendorRoot, 'plugins', 'ledger.js')).size);
  assert.match(entry.mode, /^[0-7]{3}$/);
  assert.equal(entry.origin.startsWith('~/.config/opencode/'), true);
  assert.equal(entry.origin.includes(os.userInfo().username), false);
});

test('default installPath mirrors the vendor path', (t) => {
  const dir = sandbox(t);
  const manifest = buildManifest({ vendorRoot: makeVendor(dir) });
  assert.equal(manifest.entries[0].installPath, manifest.entries[0].path);
});

test('verifyManifest passes on a clean tree and reports drift and missing', (t) => {
  const dir = sandbox(t);
  const vendorRoot = makeVendor(dir);
  const manifest = buildManifest({ vendorRoot });
  const clean = verifyManifest(manifest, vendorRoot);
  assert.equal(clean.ok, true);
  assert.equal(clean.checked, 2);
  assert.deepEqual(clean.drift, []);
  assert.deepEqual(clean.missing, []);

  fs.appendFileSync(path.join(vendorRoot, 'plugins', 'ledger.js'), '// tampered\n');
  const drifted = verifyManifest(manifest, vendorRoot);
  assert.equal(drifted.ok, false);
  assert.equal(drifted.drift.length, 1);
  assert.equal(drifted.drift[0].path, 'plugins/ledger.js');
  assert.equal(drifted.drift[0].expected, manifest.entries[1].sha256);
  assert.notEqual(drifted.drift[0].actual, drifted.drift[0].expected);

  fs.rmSync(path.join(vendorRoot, 'agents', 'build.md'));
  const missing = verifyManifest(manifest, vendorRoot);
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.missing, ['agents/build.md']);
});

test('writeManifest / readManifest round-trip', (t) => {
  const dir = sandbox(t);
  const manifest = buildManifest({ vendorRoot: makeVendor(dir) });
  const file = path.join(dir, 'out', 'manifest.json');
  writeManifest(file, manifest);
  assert.deepEqual(readManifest(file).entries.length, manifest.entries.length);
  assert.deepEqual(readManifest(file).entries[0].sha256, manifest.entries[0].sha256);
});
