import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(here, '..', 'server.mjs');

/**
 * Spawn the MCP server against a dead TCP endpoint (nothing listens on
 * 127.0.0.1:9) and drive it with newline JSON-RPC. This proves the offline
 * contract end-to-end: complete snapshot shape, no crash.
 */
async function rpcSession(calls) {
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, DOCKER_HOST: 'tcp://127.0.0.1:9' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const responses = new Map();
  let buffer = '';
  const waiters = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i).trim();
      buffer = buffer.slice(i + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined) {
        responses.set(msg.id, msg);
        const waiter = waiters.get(msg.id);
        if (waiter) {
          waiters.delete(msg.id);
          waiter(msg);
        }
      }
    }
  });
  const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
  const call = (id, method, params) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for id ${id}`)), 30000);
      waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      send({ jsonrpc: '2.0', id, method, params });
    });

  const out = [];
  try {
    await call(1, 'initialize', { protocolVersion: '2024-11-05' });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    for (const [id, name, args] of calls) {
      out.push([name, await call(id, 'tools/call', { name, arguments: args || {} })]);
    }
    out.initialized = responses.get(1);
    out.toolsList = await call(99, 'tools/list', {});
    return out;
  } finally {
    child.stdin.end();
    child.kill();
  }
}

const parseTool = (msg) => JSON.parse(msg.result.content[0].text);

test('MCP offline: initialize, tools/list, health, snapshot, arg validation', async () => {
  const results = await rpcSession([
    [2, 'docker_engine_health', {}],
    [3, 'docker_snapshot', {}],
    [4, 'docker_project_action', { project: 'shop' }], // missing action -> tool error, not crash
  ]);
  const byName = Object.fromEntries(results);

  const init = results.initialized;
  assert.equal(init.result.serverInfo.name, 'docker-engine');

  const toolNames = results.toolsList.result.tools.map((t) => t.name);
  for (const expected of [
    'docker_engine_health',
    'docker_snapshot',
    'docker_projects',
    'docker_containers',
    'docker_disk_usage',
    'docker_kubernetes',
    'docker_project_action',
    'docker_container_action',
    'docker_container_rename',
    'docker_container_update',
  ]) {
    assert.ok(toolNames.includes(expected), `missing tool ${expected}`);
  }

  const health = parseTool(byName.docker_engine_health);
  assert.equal(health.ok, true);
  assert.equal(health.engine.online, false);
  assert.ok(health.engine.attempts >= 1);

  const snapshot = parseTool(byName.docker_snapshot);
  assert.equal(snapshot.ok, false);
  assert.equal(snapshot.engine.online, false);
  assert.deepEqual(snapshot.projects, []);
  assert.equal(snapshot.counts.containers, 0);
  assert.ok(Array.isArray(snapshot.alerts) && snapshot.alerts.length >= 1);

  const badCall = byName.docker_project_action;
  assert.equal(badCall.result.isError, true);
  assert.match(badCall.result.content[0].text, /action is required/);
});
