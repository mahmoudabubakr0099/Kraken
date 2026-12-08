import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { walkFiles } from '../tui/core/fsx.mjs';
import { repoRoot } from '../tui/core/paths.mjs';

// Built by concatenation so the username never appears in this repo.
const USER = ['Mven', 'tor'].join('');

test('no vendored file contains a machine user path', () => {
  const vendor = path.join(repoRoot(), 'vendor');
  assert.equal(fs.existsSync(vendor), true, 'vendor/ must exist; run node tools/vendor.mjs first');
  const needles = [`Users/${USER}`, `Users\\${USER}`];
  const hits = [];
  for (const rel of walkFiles(vendor)) {
    const text = fs.readFileSync(path.join(vendor, rel), 'utf8');
    for (const needle of needles) {
      if (text.includes(needle)) hits.push({ file: rel, needle });
    }
  }
  assert.deepEqual(hits, []);
});

test('tests/eval session transcripts are not vendored', () => {
  assert.equal(fs.existsSync(path.join(repoRoot(), 'vendor', 'harness', 'tests', 'eval')), false);
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot(), 'manifest.json'), 'utf8'));
  assert.equal(manifest.entries.some((e) => e.path.startsWith('harness/tests/eval/')), false);
});
