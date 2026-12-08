import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  sha256File,
  sha256Tree,
  copyTree,
  walkFiles,
  isDir,
  isFile,
  backupFile,
  atomicWrite,
  setRestricted,
} from '../tui/core/fsx.mjs';

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kraken-fsx-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('sha256File matches crypto', (t) => {
  const dir = sandbox(t);
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, 'kraken');
  const expected = crypto.createHash('sha256').update('kraken').digest('hex');
  assert.equal(sha256File(file), expected);
});

test('walkFiles and sha256Tree are stable and sorted', (t) => {
  const dir = sandbox(t);
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'b.txt'), 'b');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
  fs.writeFileSync(path.join(dir, 'sub', 'c.txt'), 'c');
  assert.deepEqual(walkFiles(dir), ['a.txt', 'b.txt', 'sub/c.txt']);
  const tree = sha256Tree(dir);
  assert.deepEqual(Object.keys(tree), ['a.txt', 'b.txt', 'sub/c.txt']);
  assert.equal(tree['a.txt'], sha256File(path.join(dir, 'a.txt')));
  assert.deepEqual(sha256Tree(path.join(dir, 'missing')), {});
});

test('copyTree honors the filter', (t) => {
  const dir = sandbox(t);
  const src = path.join(dir, 'src');
  const dst = path.join(dir, 'dst');
  fs.mkdirSync(path.join(src, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(src, 'a.txt'), 'a');
  fs.writeFileSync(path.join(src, 'skip.log'), 'x');
  fs.writeFileSync(path.join(src, 'sub', 'c.txt'), 'c');
  const copied = copyTree(src, dst, { filter: (rel) => !rel.endsWith('.log') });
  assert.deepEqual(copied, ['a.txt', 'sub/c.txt']);
  assert.equal(fs.readFileSync(path.join(dst, 'sub', 'c.txt'), 'utf8'), 'c');
  assert.equal(fs.existsSync(path.join(dst, 'skip.log')), false);
});

test('backupFile uses a UTC filesystem-safe stamp', (t) => {
  const dir = sandbox(t);
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, '{}');
  const when = new Date('2026-12-08T01:02:03Z');
  const backup = backupFile(file, when);
  assert.equal(backup, `${file}.bak-20261208T010203Z`);
  assert.equal(fs.readFileSync(backup, 'utf8'), '{}');
  assert.equal(backupFile(path.join(dir, 'nope.json'), when), null);
});

test('atomicWrite writes content and leaves no temp files', (t) => {
  const dir = sandbox(t);
  const file = path.join(dir, 'nested', 'out.txt');
  atomicWrite(file, 'hello');
  assert.equal(fs.readFileSync(file, 'utf8'), 'hello');
  const leftovers = fs.readdirSync(path.dirname(file)).filter((n) => n.includes('.tmp-'));
  assert.deepEqual(leftovers, []);
});

test('isDir / isFile', (t) => {
  const dir = sandbox(t);
  fs.writeFileSync(path.join(dir, 'f'), '');
  assert.equal(isDir(dir), true);
  assert.equal(isFile(path.join(dir, 'f')), true);
  assert.equal(isFile(path.join(dir, 'nope')), false);
});

test('setRestricted (win32) spawns icacls and never throws on failure', () => {
  const calls = [];
  const fakeSpawn = (cmd, args) => {
    calls.push([cmd, args]);
    return { status: 0, stdout: 'Successfully processed 1 files;', stderr: '' };
  };
  const ok = setRestricted('C:/tmp/secret.json', {
    platform: 'win32',
    env: { USERNAME: 'tester' },
    spawn: fakeSpawn,
  });
  assert.equal(ok.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'icacls');
  assert.deepEqual(calls[0][1], ['C:/tmp/secret.json', '/inheritance:r', '/grant:r', 'tester:F']);

  const denied = setRestricted('C:/tmp/secret.json', {
    platform: 'win32',
    env: { USERNAME: 'tester' },
    spawn: () => ({ status: 1, stdout: '', stderr: 'Access is denied.' }),
  });
  assert.equal(denied.ok, false);
  assert.match(denied.detail, /denied/i);

  const noUser = setRestricted('C:/tmp/secret.json', {
    platform: 'win32',
    env: {},
    spawn: fakeSpawn,
  });
  assert.equal(noUser.ok, false);
});

test('setRestricted (posix) chmods without throwing', (t) => {
  const dir = sandbox(t);
  const file = path.join(dir, 'secret.json');
  fs.writeFileSync(file, '{}');
  const res = setRestricted(file, { platform: 'linux' });
  assert.equal(res.ok, true);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
});
