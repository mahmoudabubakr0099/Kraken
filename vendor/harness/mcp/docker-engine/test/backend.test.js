import test from 'node:test';
import assert from 'node:assert/strict';

import { parseStats } from '../lib/stats.js';
import {
  labelsOf,
  composeProject,
  kindCluster,
  containerName,
  normalizeImage,
} from '../lib/normalize.js';
import { createCache } from '../lib/cache.js';
import { emptySnapshot, createBackoff, buildHealth, OFFLINE_ALERT } from '../lib/offline.js';

// ------------------------------------------------------------------- stats
test('parseStats: cpu delta over system delta times cpus, mem minus cache', () => {
  const sample = {
    cpu_stats: {
      cpu_usage: { total_usage: 300, percpu_usage: [1, 2] },
      system_cpu_usage: 1000,
      online_cpus: 2,
    },
    precpu_stats: {
      cpu_usage: { total_usage: 100, percpu_usage: [1, 2] },
      system_cpu_usage: 600,
    },
    memory_stats: { usage: 500, limit: 9000, stats: { cache: 120 } },
  };
  // cpuDelta 200 / systemDelta 400 * 2 cpus * 100 = 100
  assert.deepEqual(parseStats(sample), { cpu: 100, mem: 380, memLimit: 9000, sampled: true });
});

test('parseStats: inactive_file fallback and null sample', () => {
  const sample = {
    cpu_stats: {},
    precpu_stats: {},
    memory_stats: { usage: 100, limit: 200, stats: { inactive_file: 40 } },
  };
  assert.deepEqual(parseStats(sample), { cpu: 0, mem: 60, memLimit: 200, sampled: true });
  assert.deepEqual(parseStats(null), { cpu: 0, mem: 0, memLimit: 0, sampled: false });
});

// --------------------------------------------------------------- normalize
test('normalize: label accessors read compose/kind labels', () => {
  const c = {
    Names: ['/app-1'],
    Id: 'abc',
    Labels: {
      'com.docker.compose.project': 'shop',
      'io.x-k8s.kind.cluster': 'dev',
    },
  };
  assert.equal(composeProject(c), 'shop');
  assert.equal(kindCluster(c), 'dev');
  assert.equal(composeProject({}), null);
  assert.deepEqual(labelsOf(null), {});
  assert.equal(containerName(c), 'app-1');
  assert.equal(containerName({ Id: 'xyz' }), 'xyz');
});

test('normalizeImage: adds :latest only when no tag follows the last slash', () => {
  assert.equal(normalizeImage('redis'), 'redis:latest');
  assert.equal(normalizeImage('redis:7'), 'redis:7');
  assert.equal(normalizeImage('ghcr.io/org/app'), 'ghcr.io/org/app:latest');
  assert.equal(normalizeImage('localhost:5000/app'), 'localhost:5000/app:latest');
  assert.equal(normalizeImage('localhost:5000/app:v2'), 'localhost:5000/app:v2');
  assert.equal(normalizeImage('app@sha256:deadbeef'), 'app:latest');
});

// ------------------------------------------------------------------- cache
test('cache: TTL hit, in-flight de-dup, rejected load is not cached', async () => {
  let now = 1000;
  const cache = createCache(100, () => now);
  let loads = 0;
  const loader = async () => {
    loads += 1;
    return loads;
  };
  const [a, b] = await Promise.all([cache.get(loader), cache.get(loader)]);
  assert.equal(a, 1);
  assert.equal(b, 1);
  assert.equal(loads, 1);
  assert.equal(await cache.get(loader), 1); // inside TTL
  now += 101;
  assert.equal(await cache.get(loader), 2); // expired

  let failures = 0;
  const failing = async () => {
    failures += 1;
    throw new Error('boom');
  };
  await assert.rejects(cache.get(failing, true));
  await assert.rejects(cache.get(failing, true));
  assert.equal(failures, 2); // retry allowed: nothing cached

  cache.invalidate();
  assert.equal(await cache.get(loader), 3);
});

// ---------------------------------------------------------------- offline
test('emptySnapshot: complete renderable shape with ok:false', () => {
  const snap = emptySnapshot({
    transport: { kind: 'tcp', target: 'tcp://127.0.0.1:9' },
    error: 'refused',
    lastSuccessAt: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(snap.ok, false);
  assert.equal(snap.error, 'refused');
  assert.equal(snap.engine.online, false);
  assert.equal(snap.engine.lastSuccessAt, '2026-01-01T00:00:00.000Z');
  assert.deepEqual(snap.projects, []);
  assert.deepEqual(snap.standalone, []);
  assert.deepEqual(snap.kubernetes, []);
  assert.equal(snap.counts.containers, 0);
  assert.equal(snap.disk.scanning, false);
  assert.deepEqual(snap.alerts, [{ level: 'error', text: OFFLINE_ALERT }]);
});

test('backoff: 5s/10s/20s/30s bounded sequence, window gate, success reset', () => {
  let now = 0;
  const backoff = createBackoff({ now: () => now });
  assert.equal(backoff.shouldProbe(), true); // before first failure
  assert.deepEqual(backoff.failure(), { retryInMs: 5000, attempts: 1 });
  assert.equal(backoff.shouldProbe(), false);
  now += 4999;
  assert.equal(backoff.shouldProbe(), false);
  now += 1;
  assert.equal(backoff.shouldProbe(), true);
  assert.deepEqual(backoff.failure(now), { retryInMs: 10000, attempts: 2 });
  now += 10000;
  assert.deepEqual(backoff.failure(now), { retryInMs: 20000, attempts: 3 });
  now += 20000;
  assert.deepEqual(backoff.failure(now), { retryInMs: 30000, attempts: 4 });
  now += 30000;
  assert.deepEqual(backoff.failure(now), { retryInMs: 30000, attempts: 5 }); // capped
  assert.deepEqual(backoff.success(), { retryInMs: 0, attempts: 0 });
  assert.equal(backoff.shouldProbe(), true);
  assert.equal(backoff.snapshot().retryInMs, 0);
});

test('buildHealth: online zeroes retry fields, offline passes them through', () => {
  const online = buildHealth({
    pid: 1,
    uptime: 2,
    transport: { kind: 'pipe', target: 'x' },
    engine: { online: true, checkedAt: 't', lastSuccessAt: 's', error: 'x', retryInMs: 999, attempts: 9 },
  });
  assert.equal(online.engine.online, true);
  assert.equal(online.engine.retryInMs, 0);
  assert.equal(online.engine.attempts, 0);
  assert.equal(online.engine.error, 'x');

  const offline = buildHealth({
    pid: 1,
    uptime: 2,
    transport: { kind: 'pipe', target: 'x' },
    engine: { online: false, checkedAt: 't', lastSuccessAt: null, error: 'down', retryInMs: 5000, attempts: 1 },
  });
  assert.equal(offline.engine.retryInMs, 5000);
  assert.equal(offline.engine.error, 'down');
});
