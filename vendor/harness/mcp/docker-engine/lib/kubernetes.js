import { run } from './exec.js';
import { createCache } from './cache.js';

/**
 * kubectl access for the Kubernetes panel.
 *
 * `server/state.js` rebuilds its snapshot every 4 s, and every rebuild used to
 * spawn kubectl for the active context plus a node/pod pair for each context.
 * The dashboard has to stay cheap while the machine is also running a game, so
 * both readers are TTL-cached (server/cache.js):
 *
 *   - `currentContext()`  -> 60 s. The active context is local kubeconfig state
 *     that only changes when the user switches context; a minute of staleness
 *     is invisible, and it removes 14 of every 15 `kubectl config` spawns.
 *   - `queryCluster(ctx)` -> 15 s per context. Nodes and pods change on a human
 *     timescale, so a new pod still shows within a few rebuilds, while two
 *     kubectl children per rebuild become two per 15 s.
 *
 * Freshness is only traded for cache when a caller explicitly asks: pass
 * `{ force: true }` to probe immediately. Ordinary polls ride the window.
 * Failures are never cached as errors here: a failed read resolves to
 * `null` / `{ reachable: false, error }` and that plain value is cached, so the
 * next window retries at most one TTL later.
 */
const CONTEXT_TTL_MS = 60_000;
const CLUSTER_TTL_MS = 15_000;

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// Caches are created on first use so a test can inject a fake clock (`now`)
// before the window starts. Production callers never pass it.
let contextCache;
const clusterCaches = new Map();

function contextCacheFor(now) {
  if (!contextCache) contextCache = createCache(CONTEXT_TTL_MS, now);
  return contextCache;
}

function clusterCacheFor(context, now) {
  let cache = clusterCaches.get(context);
  if (!cache) {
    // A handful of contexts at most (kind clusters plus the active one).
    cache = createCache(CLUSTER_TTL_MS, now);
    clusterCaches.set(context, cache);
  }
  return cache;
}

/**
 * Name of the active kubectl context, or null when kubectl cannot answer.
 * Cached for 60 s; `force` (and the test-only `now` clock) are optional.
 */
export function currentContext({ force = false, now } = {}) {
  return contextCacheFor(now).get(async () => {
    const result = await run('kubectl', ['config', 'current-context'], { timeout: 6000 });
    return result.ok ? result.stdout.trim() : null;
  }, force);
}

/**
 * Read one context. Nodes and pods are requested in parallel; a context that
 * answers neither is reported unreachable instead of breaking the dashboard.
 * Cached for 15 s per context; `force` (and the test-only `now` clock) are
 * optional.
 */
export function queryCluster(context, { force = false, now } = {}) {
  return clusterCacheFor(context, now).get(() => readCluster(context), force);
}

async function readCluster(context) {
  const [nodesResult, podsResult] = await Promise.all([
    run('kubectl', ['--context', context, 'get', 'nodes', '-o', 'json', '--request-timeout=6s']),
    run('kubectl', ['--context', context, 'get', 'pods', '-A', '-o', 'json', '--request-timeout=6s']),
  ]);

  const nodesDoc = nodesResult.ok ? parseJson(nodesResult.stdout) : null;
  const podsDoc = podsResult.ok ? parseJson(podsResult.stdout) : null;
  const reachable = Boolean(nodesDoc || podsDoc);
  const error = reachable
    ? null
    : (nodesResult.error || podsResult.error || 'kubectl did not answer').split('\n')[0];

  const nodes = (nodesDoc?.items || []).map((node) => ({
    name: node.metadata?.name,
    ready: (node.status?.conditions || []).some((condition) => condition.type === 'Ready' && condition.status === 'True'),
    roles: Object.keys(node.metadata?.labels || {})
      .filter((key) => key.startsWith('node-role.kubernetes.io/'))
      .map((key) => key.split('/')[1]),
    version: node.status?.nodeInfo?.kubeletVersion || null,
    ip: (node.status?.addresses || []).find((address) => address.type === 'InternalIP')?.address || null,
    created: node.metadata?.creationTimestamp || null,
  })).sort((a, b) => a.name.localeCompare(b.name));

  const pods = (podsDoc?.items || []).map((pod) => {
    const statuses = pod.status?.containerStatuses || [];
    const declared = (pod.spec?.containers || []).length;
    const ready = statuses.filter((status) => status.ready).length;
    const total = statuses.length || declared;
    const restarts = statuses.reduce((sum, status) => sum + (status.restartCount || 0), 0);
    return {
      namespace: pod.metadata?.namespace,
      name: pod.metadata?.name,
      phase: pod.status?.phase || 'Unknown',
      ready: `${ready}/${total}`,
      restarts,
      node: pod.spec?.nodeName || null,
      images: (pod.spec?.containers || []).map((container) => container.image),
      created: pod.metadata?.creationTimestamp || null,
    };
  }).sort((a, b) => `${a.namespace}/${a.name}`.localeCompare(`${b.namespace}/${b.name}`));

  return { reachable, error, nodes, pods };
}
