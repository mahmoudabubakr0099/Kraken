import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeMcpServer } from '../tui/steps/7-bridge.mjs';

const ENTRY = {
  name: 'opencode-remote',
  command: 'python',
  args: ['C:/hermes/mcp-servers/opencode-remote/server.py'],
  enabled: true,
  timeout: 300,
};

test('mergeMcpServer inserts the entry without reformatting other lines', () => {
  const yaml = [
    'model: something',
    'mcp_servers:',
    '  other:',
    '    command: node',
    'platforms:',
    '  webhook:',
    '    enabled: true',
    '',
  ].join('\n');
  const merged = mergeMcpServer(yaml, ENTRY);
  assert.equal(merged.changed, true);
  const lines = merged.text.split('\n');
  for (const line of yaml.split('\n')) assert.equal(lines.includes(line), true, `preserved: ${line}`);
  const block = [
    '  opencode-remote:',
    '    command: python',
    '    args:',
    '      - C:/hermes/mcp-servers/opencode-remote/server.py',
    '    enabled: true',
    '    timeout: 300',
  ].join('\n');
  assert.equal(merged.text.includes(block), true);
  // Inserted directly under mcp_servers, before platforms.
  assert.equal(merged.text.indexOf('opencode-remote') < merged.text.indexOf('platforms:'), true);
});

test('mergeMcpServer is idempotent and preserves CRLF', () => {
  const yaml = 'mcp_servers:\r\n  other:\r\n    command: node\r\n';
  const first = mergeMcpServer(yaml, ENTRY);
  assert.equal(first.text.includes('\r\n'), true);
  const second = mergeMcpServer(first.text, ENTRY);
  assert.equal(second.changed, false);
  assert.equal(second.text, first.text);
});

test('mergeMcpServer appends a section when mcp_servers is absent', () => {
  const merged = mergeMcpServer('model: x\n', ENTRY);
  assert.equal(merged.changed, true);
  assert.equal(merged.text.startsWith('model: x\nmcp_servers:\n'), true);
});
