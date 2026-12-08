import test from 'node:test';
import assert from 'node:assert/strict';

import { projectAction } from '../lib/actions.js';

function container(id, name, service, state) {
  return {
    Id: id,
    Names: [`/${name}`],
    State: state,
    Labels: {
      'com.docker.compose.project': 'shop',
      'com.docker.compose.service': service,
    },
  };
}

function fakeEngine(containers) {
  const posts = [];
  return {
    posts,
    async getJson(path) {
      assert.equal(path, '/containers/json?all=1');
      return containers;
    },
    async post(path, opts) {
      posts.push({ path, timeout: opts.timeout });
      return '';
    },
  };
}

test('start: infra (postgres) starts before the app; running containers are skipped', async () => {
  const engine = fakeEngine([
    container('app1', 'shop-app-1', 'app', 'exited'),
    container('pg1', 'shop-db-1', 'postgres', 'created'),
    container('rd1', 'shop-cache-1', 'redis', 'running'),
  ]);
  const result = await projectAction('shop', 'start', engine);
  assert.equal(result.ok, true);
  assert.deepEqual(result.done.sort(), ['shop-app-1', 'shop-db-1']);
  assert.equal(result.skipped, 1);
  // Infra phase runs strictly before the app phase.
  assert.equal(engine.posts[0].path, '/containers/pg1/start');
  assert.equal(engine.posts[1].path, '/containers/app1/start');
});

test('stop: apps stop before infra, with t=10', async () => {
  const engine = fakeEngine([
    container('pg1', 'shop-db-1', 'postgres', 'running'),
    container('app1', 'shop-app-1', 'app', 'running'),
  ]);
  const result = await projectAction('shop', 'stop', engine);
  assert.equal(result.ok, true);
  assert.equal(engine.posts[0].path, '/containers/app1/stop?t=10');
  assert.equal(engine.posts[1].path, '/containers/pg1/stop?t=10');
});

test('unknown project is a 404 and unknown action a 400, neither POSTs', async () => {
  const engine = fakeEngine([container('app1', 'shop-app-1', 'app', 'running')]);
  const missing = await projectAction('nope', 'start', engine);
  assert.deepEqual(
    { ok: missing.ok, status: missing.status },
    { ok: false, status: 404 },
  );
  const bad = await projectAction('shop', 'explode', engine);
  assert.equal(bad.status, 400);
  assert.equal(engine.posts.length, 0);
});

test('a failing container in the phase is reported, others still complete', async () => {
  const posts = [];
  const engine = {
    async getJson() {
      return [
        container('app1', 'shop-app-1', 'app', 'exited'),
        container('app2', 'shop-app-2', 'app', 'exited'),
      ];
    },
    async post(path) {
      posts.push(path);
      if (path.includes('app1')) throw new Error('docker 500 boom');
      return '';
    },
  };
  const result = await projectAction('shop', 'start', engine);
  assert.equal(result.ok, false);
  assert.deepEqual(result.done, ['shop-app-2']);
  assert.equal(result.errors.length, 1);
  assert.equal(posts.length, 2);
});
