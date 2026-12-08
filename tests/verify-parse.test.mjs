import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMcpList } from '../tui/steps/8-verify.mjs';
import { modelsUrl } from '../tui/steps/6-providers.mjs';

test('parseMcpList reads glyph-prefixed server lines', () => {
  const text = [
    '\u2713 Browse    connected',
    '\u2717 Graphify  disconnected',
    'Hermes    needs auth',
    'Docker    connected',
    '',
  ].join('\n');
  const parsed = parseMcpList(text);
  assert.equal(parsed.Browse.status, 'connected');
  assert.equal(parsed.Graphify.status, 'disconnected');
  assert.equal(parsed.Hermes.status, 'needs auth');
  assert.equal(parsed.Docker.status, 'connected');
});

test('parseMcpList strips ANSI color codes', () => {
  const parsed = parseMcpList('\x1b[32m\u2713\x1b[0m SearXNG  connected\n');
  assert.equal(parsed.SearXNG.status, 'connected');
});

test('modelsUrl appends /models to the configured base (no guessed /v1)', () => {
  assert.equal(modelsUrl('https://api.freepi.ai/v1'), 'https://api.freepi.ai/v1/models');
  assert.equal(modelsUrl('https://api.deepai.org/deepai_code'), 'https://api.deepai.org/deepai_code/models');
  assert.equal(modelsUrl('http://127.0.0.1:31416/v1/'), 'http://127.0.0.1:31416/v1/models');
});
