import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planRollback, applyRollback } from '../tui/core/rollback.mjs';
import { sha256File } from '../tui/core/fsx.mjs';

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kraken-rollback-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function reportWith(actions) {
  return {
    schema: 1,
    mode: 'install',
    steps: [{ id: 'harness', title: 'harness', status: 'ok', actions, checks: [] }],
    backups: [],
  };
}

test('planRollback restores backed-up writes and deletes created files', (t) => {
  const dir = sandbox(t);
  const restoredFile = path.join(dir, 'config.json');
  const createdFile = path.join(dir, 'new-plugin.js');
  const backupPath = path.join(dir, 'config.json.bak-20261208T000000Z');
  fs.writeFileSync(backupPath, '{"old":true}\n');
  fs.writeFileSync(restoredFile, '{"new":true}\n');
  fs.writeFileSync(createdFile, 'export {};\n');

  const report = reportWith([
    {
      type: 'write',
      path: restoredFile,
      status: 'ok',
      sha256: sha256File(restoredFile),
      sha256Before: sha256File(backupPath),
      backupPath,
    },
    { type: 'write', path: createdFile, status: 'ok', sha256: sha256File(createdFile), sha256Before: null, backupPath: null },
    { type: 'mkdir', path: dir, status: 'ok', sha256: null, backupPath: null },
  ]);
  const plan = planRollback(report);
  assert.deepEqual(plan, [
    { path: restoredFile, backupPath, sha256Before: sha256File(backupPath), action: 'restore' },
    { path: createdFile, backupPath: null, sha256Before: null, action: 'delete' },
  ]);

  const result = applyRollback(plan);
  assert.deepEqual(result.restored, [restoredFile]);
  assert.deepEqual(result.deleted, [createdFile]);
  assert.deepEqual(result.mismatches, []);
  assert.equal(fs.readFileSync(restoredFile, 'utf8'), '{"old":true}\n');
  assert.equal(fs.existsSync(createdFile), false);
});

test('real backup round-trip: overwrite then rollback restores the original hash', (t) => {
  const dir = sandbox(t);
  const file = path.join(dir, 'config.json');
  const original = '{"original":true}\n';
  fs.writeFileSync(file, original);
  const hashA = sha256File(file);

  // Installer: keep a backup of A, then overwrite with B.
  const backupPath = path.join(dir, 'config.json.bak-20261208T000000Z');
  fs.copyFileSync(file, backupPath);
  fs.writeFileSync(file, '{"installed":true}\n');
  const hashB = sha256File(file);
  assert.notEqual(hashA, hashB);

  const report = reportWith([
    { type: 'write', path: file, status: 'ok', sha256: hashB, sha256Before: hashA, backupPath },
  ]);
  const plan = planRollback(report);
  assert.deepEqual(plan, [{ path: file, backupPath, sha256Before: hashA, action: 'restore' }]);

  const result = applyRollback(plan);
  assert.deepEqual(result.mismatches, []);
  assert.deepEqual(result.restored, [file]);
  assert.equal(sha256File(file), hashA);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});

test('applyRollback reports sha256 mismatches after restore', (t) => {
  const dir = sandbox(t);
  const file = path.join(dir, 'config.json');
  const backupPath = path.join(dir, 'config.json.bak-x');
  fs.writeFileSync(backupPath, 'actual-content');
  fs.writeFileSync(file, 'new-content');
  const plan = [
    {
      path: file,
      backupPath,
      sha256Before: 'deadbeef'.repeat(8),
      action: 'restore',
    },
  ];
  const result = applyRollback(plan);
  assert.deepEqual(result.restored, [file]);
  assert.equal(result.mismatches.length, 1);
  assert.equal(result.mismatches[0].path, file);
  assert.equal(result.mismatches[0].expected, 'deadbeef'.repeat(8));
  assert.equal(result.mismatches[0].actual, sha256File(file));
});

test('applyRollback reports a missing backup as a mismatch', (t) => {
  const dir = sandbox(t);
  const plan = [
    {
      path: path.join(dir, 'config.json'),
      backupPath: path.join(dir, 'gone.bak'),
      sha256Before: 'abc',
      action: 'restore',
    },
  ];
  const result = applyRollback(plan);
  assert.deepEqual(result.restored, []);
  assert.equal(result.mismatches.length, 1);
  assert.equal(result.mismatches[0].actual, null);
});

test('planRollback rejects an invalid report', () => {
  assert.throws(() => planRollback(null), /invalid report/);
});
