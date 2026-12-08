import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  loadStore,
  getKey,
  setKey,
  saveStore,
  resolveKey,
  redact,
  secretLiteralScan,
  secretFor,
  secretStoreName,
  storePath,
} from '../tui/core/secrets.mjs';
import { walkFiles } from '../tui/core/fsx.mjs';
import { repoRoot } from '../tui/core/paths.mjs';

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kraken-secrets-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const fakeSpawn = () => ({ status: 0, stdout: '', stderr: '' });

test('loadStore returns an empty store when the file is missing', (t) => {
  const dir = sandbox(t);
  assert.deepEqual(loadStore(dir), { version: 1, providers: {} });
});

test('loadStore refuses invalid JSON without echoing content', (t) => {
  const dir = sandbox(t);
  const file = storePath(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{ not json');
  assert.throws(() => loadStore(dir), /not valid JSON/);
});

test('setKey/getKey preserve the existing field name and metadata', () => {
  const store = { version: 1, providers: { freepi: { token: 'old', baseURL: 'http://x', fingerprint: 'fp' } } };
  setKey(store, 'freepi', 'new-value');
  assert.equal(store.providers.freepi.token, 'new-value');
  assert.equal(store.providers.freepi.key, undefined);
  assert.equal(store.providers.freepi.baseURL, 'http://x');
  assert.equal(getKey(store, 'freepi'), 'new-value');

  setKey(store, 'deepai', 'uuid-key');
  assert.equal(store.providers.deepai.key, 'uuid-key');
  assert.equal(getKey(store, 'deepai'), 'uuid-key');
  assert.equal(getKey(store, 'missing'), null);
});

test('saveStore writes atomically with restricted permissions and no values in the result', (t) => {
  const dir = sandbox(t);
  const store = { version: 1, providers: {} };
  setKey(store, 'deepai', 'super-secret-value');
  const res = saveStore(store, {
    configDir: dir,
    restrictOpts: process.platform === 'win32' ? { spawn: fakeSpawn } : {},
  });
  assert.equal(res.path, storePath(dir));
  assert.equal(res.restricted.ok, true);
  assert.equal(JSON.stringify(res).includes('super-secret-value'), false);
  const onDisk = JSON.parse(fs.readFileSync(storePath(dir), 'utf8'));
  assert.equal(onDisk.providers.deepai.key, 'super-secret-value');
  assert.equal(onDisk.version, 1);
});

test('resolveKey reads env vars first, then the store', () => {
  const store = { version: 1, providers: { 'my-service': { key: 'from-store' } } };
  assert.equal(resolveKey('my-service', { env: {}, store }), 'from-store');
  assert.equal(resolveKey('my-service', { env: { MY_SERVICE_API_KEY: 'from-api-env' }, store }), 'from-api-env');
  assert.equal(
    resolveKey('my-service', { env: { MY_SERVICE_API_KEY: 'a', KRAKEN_MY_SERVICE_KEY: 'b' }, store }),
    'b',
  );
  assert.equal(resolveKey('unknown', { env: {} }), null);
});

test('resolveKey accepts the harness token conventions in documented order', () => {
  // KRAKEN_<N>_KEY > KRAKEN_<N>_TOKEN > <N>_API_KEY > <N>_TOKEN > store
  assert.equal(resolveKey('freepi', { env: { FREEPI_TOKEN: 't1' } }), 't1');
  assert.equal(resolveKey('freepi', { env: { FREELMAPI_KEY: 'x', FREEPI_TOKEN: 't1' } }), 't1');
  assert.equal(
    resolveKey('freepi', { env: { KRAKEN_FREEPI_TOKEN: 'k1', FREEPI_TOKEN: 't1' } }),
    'k1',
  );
  assert.equal(
    resolveKey('freepi', { env: { FREEPI_API_KEY: 'a1', FREEPI_TOKEN: 't1' } }),
    'a1',
  );
  assert.equal(
    resolveKey('freepi', { env: { KRAKEN_FREEPI_KEY: 'k0', KRAKEN_FREEPI_TOKEN: 'k1' } }),
    'k0',
  );
  const store = { version: 1, providers: { freepi: { token: 'from-store' } } };
  assert.equal(resolveKey('freepi', { env: {}, store }), 'from-store');
});

test('secretFor maps template provider ids to secrets-store names', () => {
  const store = {
    version: 1,
    providers: { deepai: { key: 'deepai-key' }, freepi: { token: 'freepi-token' } },
  };
  assert.equal(secretStoreName('deepai-free'), 'deepai');
  assert.equal(secretFor('deepai-free', { env: {}, store }), 'deepai-key');
  assert.equal(secretFor('freepi', { env: {}, store }), 'freepi-token');
  assert.equal(secretFor('deepai-free', { env: { KRAKEN_DEEPAI_KEY: 'env-deepai' }, store }), 'env-deepai');
  assert.equal(secretFor('openrouter', { env: {}, store }), null);
  assert.throws(() => secretFor('not-a-provider', { env: {}, store }), /unknown secret provider/);
});

test('redact never returns the value', () => {
  assert.equal(redact('sk-live-abc'), '[REDACTED]');
});

test('secretLiteralScan flags a synthetic sk- literal', () => {
  const fake = 'sk-' + 'A1b2C3d4E5f6G7h8I9j0K1l2';
  const hits = secretLiteralScan(`const key = '${fake}';`);
  assert.equal(hits.length > 0, true);
  assert.equal(hits.some((h) => h.pattern === 'sk-'), true);
  assert.equal(JSON.stringify(hits).includes(fake), false);
});

test('secretLiteralScan flags UUID, JWT, freellmapi and assignment literals', () => {
  const uuid = ['123e4567', '-e89b', '-42d3', '-a456', '-426614174000'].join('');
  assert.equal(secretLiteralScan(`id: ${uuid}`).some((h) => h.pattern === 'uuid'), true);
  const jwt = ['eyJ', 'hbGciOi', 'JIUzI1NiJ9', '.', 'eyJ', 'zdWIiOi', 'IxMjM0NTY3ODkwIn0'].join('');
  assert.equal(secretLiteralScan(jwt).some((h) => h.pattern === 'jwt'), true);
  assert.equal(secretLiteralScan('freellmapi-' + 'abc12345def').some((h) => h.pattern === 'freellmapi'), true);
  const assignment = 'apiKey: "' + ['Abc123', 'Xyz789', 'Abc123', 'Xyz789'].join('') + '"';
  assert.equal(secretLiteralScan(assignment).some((h) => h.pattern === 'assignment'), true);
});

test('secretLiteralScan ignores placeholders', () => {
  for (const text of [
    'apiKey: "{{SECRET:deepai}}"',
    'apiKey: "your-key-here"',
    'apiKey: "changeme"',
    'apiKey: "<redacted>"',
    'apiKey: "[REDACTED]"',
    'token: "{{SECRET:freepi}}"',
  ]) {
    assert.deepEqual(secretLiteralScan(text), [], text);
  }
});

test('vendor tree scans clean (0 secret-literal hits)', () => {
  const vendor = path.join(repoRoot(), 'vendor');
  assert.equal(fs.existsSync(vendor), true, 'vendor/ must exist; run node tools/vendor.mjs first');
  const hits = [];
  for (const rel of walkFiles(vendor)) {
    const file = path.join(vendor, rel);
    const text = fs.readFileSync(file, 'utf8');
    for (const hit of secretLiteralScan(text)) hits.push({ file: rel, pattern: hit.pattern });
  }
  assert.deepEqual(hits, []);
});
