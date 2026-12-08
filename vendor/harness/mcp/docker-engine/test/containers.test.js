import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createContainerService,
  validateContainerName,
  validateUpdate,
} from '../lib/containers.js';

/**
 * Minimal fake engine honoring the container service contract:
 * getJsonStatus(path) -> {status, body}; postJson(path, opts) -> {status, body}.
 */
function fakeEngine({ inspect = {}, listing = [], onPost = null } = {}) {
  const gets = [];
  const posts = [];
  return {
    gets,
    posts,
    async getJsonStatus(path) {
      gets.push(path);
      if (path === '/containers/json?all=1') return { status: 200, body: listing };
      const match = path.match(/^\/containers\/([^/]+)\/json$/);
      if (match) {
        const found = inspect[decodeURIComponent(match[1])];
        if (found) return { status: 200, body: found };
        return { status: 404, body: { message: 'no such container' } };
      }
      return { status: 500, body: null };
    },
    async getJson() {
      throw new Error('getJson not used by the container service');
    },
    async postJson(path, opts = {}) {
      posts.push({ path, opts });
      if (onPost) return onPost(path, opts);
      return { status: 204, body: null };
    },
  };
}

const runningWeb = { Id: 'abc123', Name: '/web', State: { Status: 'running' } };

// ------------------------------------------------------------ name rules
test('validateContainerName: charset, length, and dot-dot rules', () => {
  assert.deepEqual(validateContainerName(' web-1 '), { ok: true, name: 'web-1' });
  assert.equal(validateContainerName('a').ok, false);
  assert.equal(validateContainerName('bad name').ok, false);
  assert.equal(validateContainerName('bad..name').ok, false);
  assert.equal(validateContainerName(42).ok, false);
  assert.equal(validateContainerName('x'.repeat(129)).ok, false);
});

// ---------------------------------------------------------- update rules
test('validateUpdate: allowlist, 6 MiB floor, and the 2x swap default mirror', () => {
  const SIX_MIB = 6 * 1024 * 1024;
  assert.equal(validateUpdate({ memory: SIX_MIB - 1 }).ok, false);
  const memOnly = validateUpdate({ memory: 512 * 1024 * 1024 });
  assert.equal(memOnly.ok, true);
  assert.equal(memOnly.body.MemorySwap, 1024 * 1024 * 1024); // Docker default mirrored
  const explicitSwap = validateUpdate({ memory: 512 * 1024 * 1024, memorySwap: -1 });
  assert.equal(explicitSwap.body.MemorySwap, -1); // explicit always wins
  assert.equal(validateUpdate({ memory: 512 * 1024 * 1024, memorySwap: 256 * 1024 * 1024 }).ok, false); // swap below memory
  assert.equal(validateUpdate({ nope: 1 }).ok, false);
  assert.equal(validateUpdate({ nanoCpus: 5 }).ok, false);
  assert.equal(
    validateUpdate({ restartPolicy: { name: 'unless-stopped', MaximumRetryCount: 3 } }).body.RestartPolicy.Name,
    'unless-stopped',
  );
  assert.equal(validateUpdate({ restartPolicy: { name: 'sometimes' } }).ok, false);
});

// ---------------------------------------------------------------- service
test('rename: success returns previousName and POSTs to the id endpoint', async () => {
  const engine = fakeEngine({
    inspect: { web: runningWeb },
    listing: [{ Id: 'abc123', Names: ['/web'] }],
  });
  const service = createContainerService(engine);
  const result = await service.rename('web', 'web2');
  assert.deepEqual(result, {
    ok: true,
    status: 200,
    action: 'rename',
    id: 'abc123',
    name: 'web2',
    previousName: 'web',
    changed: true,
  });
  assert.equal(engine.posts.length, 1);
  assert.equal(engine.posts[0].path, '/containers/abc123/rename?name=web2');
});

test('rename: name in use is a 409 without any POST', async () => {
  const engine = fakeEngine({
    inspect: { web: runningWeb },
    listing: [
      { Id: 'abc123', Names: ['/web'] },
      { Id: 'def456', Names: ['/target'] },
    ],
  });
  const service = createContainerService(engine);
  const result = await service.rename('web', 'target');
  assert.equal(result.ok, false);
  assert.equal(result.status, 409);
  assert.equal(result.code, 'name_conflict');
  assert.equal(engine.posts.length, 0);
});

test('start: engine 304 (already running) is success with changed:false', async () => {
  const engine = fakeEngine({ onPost: async () => ({ status: 304, body: null }) });
  const service = createContainerService(engine);
  const result = await service.start('web');
  assert.deepEqual(result, { ok: true, status: 200, action: 'start', changed: false });
});

test('pause: stopped container is a 409 invalid_state without POSTing', async () => {
  const stopped = { Id: 'abc123', Name: '/web', State: { Status: 'exited' } };
  const engine = fakeEngine({ inspect: { web: stopped } });
  const service = createContainerService(engine);
  const result = await service.pause('web');
  assert.equal(result.ok, false);
  assert.equal(result.status, 409);
  assert.equal(result.code, 'invalid_state');
  assert.equal(engine.posts.length, 0);
});

test('update: sends mapped allowlist body and surfaces engine warnings', async () => {
  const engine = fakeEngine({
    onPost: async () => ({ status: 200, body: { Warnings: ['cgroup v2 note'] } }),
  });
  const service = createContainerService(engine);
  const result = await service.update('web', { cpuShares: 512 });
  assert.equal(result.ok, true);
  assert.deepEqual(result.warnings, ['cgroup v2 note']);
  assert.deepEqual(engine.posts[0].opts.body, { CpuShares: 512 });
});

test('update: unknown field is rejected before any POST', async () => {
  const engine = fakeEngine();
  const service = createContainerService(engine);
  const result = await service.update('web', { privileged: true });
  assert.equal(result.ok, false);
  assert.equal(result.status, 400);
  assert.equal(result.code, 'invalid_patch');
  assert.equal(engine.posts.length, 0);
});
