// Unit tests for the build-fix round:
//   FIX A  - every dry-run step is would-do (GOAL #4)
//   FIX B  - exitCodeFor: fatal failed or blocked only
//   FIX C  - FreeLLMAPI env spellings and the rendered freellmapi block
//   FIX E  - status classification + scrubbed body head + configured providers
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exitCodeFor, main } from '../tui/index.mjs';
import { resolveKey } from '../tui/core/secrets.mjs';
import { renderConfig } from '../tui/steps/5-config.mjs';
import {
  classifyStatus,
  scrubBodyHead,
  configuredProviders,
  chatUrl,
} from '../tui/steps/6-providers.mjs';

function stepsReport(steps) {
  return { steps };
}

test('exitCodeFor: fatal failed step exits 1', () => {
  assert.equal(exitCodeFor(stepsReport([{ status: 'failed', fatal: true }])), 1);
});

test('exitCodeFor: non-fatal failed step exits 0 (warnings only)', () => {
  assert.equal(exitCodeFor(stepsReport([{ status: 'failed', fatal: false }])), 0);
  assert.equal(
    exitCodeFor(stepsReport([{ status: 'ok' }, { status: 'failed', fatal: false }, { status: 'skipped' }])),
    0,
  );
});

test('exitCodeFor: any blocked step exits 1 even without a fatal failure', () => {
  assert.equal(exitCodeFor(stepsReport([{ status: 'blocked', fatal: false }])), 1);
  assert.equal(exitCodeFor(stepsReport([{ status: 'ok' }, { status: 'blocked' }])), 1);
});

test('exitCodeFor: clean and empty reports exit 0', () => {
  assert.equal(exitCodeFor(stepsReport([])), 0);
  assert.equal(exitCodeFor(stepsReport([{ status: 'ok' }, { status: 'skipped' }, { status: 'would-do' }])), 0);
});

test('resolveKey accepts all four documented FreeLLMAPI env spellings', () => {
  for (const name of ['KRAKEN_FREELMAPI_KEY', 'KRAKEN_FREELLMAPI_KEY', 'FREELMAPI_KEY', 'FREELLMAPI_KEY']) {
    assert.equal(resolveKey('freellmapi', { env: { [name]: `value-${name}` } }), `value-${name}`, name);
  }
  assert.equal(
    resolveKey('freellmapi', { env: { KRAKEN_FREELLMAPI_KEY: 'double', KRAKEN_FREELMAPI_KEY: 'single' } }),
    'single',
    'KRAKEN_FREELMAPI_KEY wins over the double-L spelling',
  );
});

test('rendered config keeps the freellmapi provider block when KRAKEN_FREELMAPI_KEY is set', () => {
  const { parsed } = renderConfig({
    env: { KRAKEN_FREELMAPI_KEY: 'x'.repeat(40) },
    secrets: { version: 1, providers: {} },
    detect: {},
    home: path.join(os.tmpdir(), 'kraken-unit-home'),
    configDir: path.join(os.tmpdir(), 'kraken-unit-home', '.config', 'opencode'),
    channelId: '0',
    webhookRoute: null,
  });
  assert.ok(parsed.providers && parsed.providers.freellmapi, 'freellmapi provider block must be rendered');
  assert.equal(parsed.providers.freellmapi.settings.baseURL, 'http://127.0.0.1:31416/v1');
});

test('classifyStatus maps HTTP failures to the documented reasons', () => {
  assert.equal(classifyStatus(401), 'invalid or expired key');
  assert.equal(classifyStatus(403), 'invalid or expired key');
  assert.equal(classifyStatus(404), 'model or endpoint not found');
  assert.equal(classifyStatus(429), 'rate limited');
  assert.equal(classifyStatus(500), 'provider unavailable');
  assert.equal(classifyStatus(503), 'provider unavailable');
  assert.equal(classifyStatus(400), null);
});

test('scrubBodyHead strips key-shaped text and caps the head at 200 chars', () => {
  const out = scrubBodyHead('apiKey: sk-abcdefgh12345678 and freellmapi-abcdefgh1234');
  assert.equal(out.includes('sk-abcdefgh12345678'), false);
  assert.equal(out.includes('freellmapi-abcdefgh1234'), false);
  assert.equal(scrubBodyHead('x'.repeat(500)).length <= 203, true);
});

test('chatUrl appends chat/completions without doubling a version segment', () => {
  assert.equal(chatUrl('https://api.freepi.ai/v1/'), 'https://api.freepi.ai/v1/chat/completions');
  assert.equal(chatUrl('https://api.deepai.org/deepai_code'), 'https://api.deepai.org/deepai_code/chat/completions');
});

test('configuredProviders reads baseURL, key, headers and first model from opencode.jsonc', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kraken-providers-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(dir, 'opencode.jsonc'),
    JSON.stringify({
      providers: {
        freellmapi: {
          settings: { baseURL: 'http://127.0.0.1:31416/v1', apiKey: 'literal-key' },
          headers: { 'x-kraken-source': 'opencode' },
          models: { auto: {}, 'auto:smart': {} },
        },
        openrouter: { settings: { apiKey: 'or-key' }, models: { free: {} } },
      },
    }),
  );
  const entries = configuredProviders({ configDir: dir });
  const byId = Object.fromEntries(entries.map((entry) => [entry.id, entry]));
  assert.equal(byId.freellmapi.baseURL, 'http://127.0.0.1:31416/v1');
  assert.equal(byId.freellmapi.apiKey, 'literal-key');
  assert.equal(byId.freellmapi.model, 'auto');
  assert.equal(byId.freellmapi.headers['x-kraken-source'], 'opencode');
  assert.equal(byId.openrouter.baseURL, 'https://openrouter.ai/api/v1', 'documented baseURL fallback');
});

test('dry-run marks all 8 steps would-do with readOnly flags', { timeout: 240_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kraken-dryrun-'));
  const reportPath = path.join(home, 'r.json');
  const originalWrite = process.stdout.write;
  process.stdout.write = () => true; // keep the test output clean
  let code;
  try {
    code = await main(['--dry-run', '--home', home, '--report', reportPath], { env: { ...process.env } });
  } finally {
    process.stdout.write = originalWrite;
  }
  assert.equal(code, 0, 'dry-run exit code');
  assert.equal(fs.existsSync(reportPath), true, 'dry-run report written');
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  assert.equal(report.mode, 'dry-run');
  assert.equal(report.steps.length, 8, `expected 8 steps, got ${report.steps.length}`);
  for (const step of report.steps) {
    assert.equal(step.status, 'would-do', `step ${step.id} must be would-do, got ${step.status}`);
    assert.equal(typeof step.readOnly, 'boolean', `step ${step.id} must record readOnly`);
    assert.ok(step.reason, `step ${step.id} must keep a reason`);
  }
  fs.rmSync(home, { recursive: true, force: true });
});
