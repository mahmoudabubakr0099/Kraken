/**
 * Offline snapshot + retry backoff helpers.
 *
 * Pure module: nothing here touches the Docker transport, spawns a child
 * process or reads the world beyond an injected clock. `server/state.js`
 * composes these with the live build, and unit tests exercise them directly.
 *
 * Why this exists: `/api/state` must always answer with the COMPLETE Snapshot
 * shape, even when the engine is stopped. A partial `{ ok:false, error }`
 * object used to reach the browser and every consumer crashed on the missing
 * arrays/counts. `emptySnapshot()` is that contract in one place.
 */

/** Copy shown when the engine cannot be reached. Kept in sync with the UI. */
export const OFFLINE_ALERT =
  'Docker engine is not reachable. Nothing can be read or changed until it is started.';

const DASH = '—';

function text(value, fallback) {
  return typeof value === 'string' && value.trim() ? value : fallback;
}

/**
 * A complete, renderable snapshot for "the engine is not reachable".
 *
 * Every top-level key matches the online snapshot from `buildState()` so a
 * consumer can render it without a single `undefined` guard. `retryInMs` and
 * `attempts` are accepted so `state.js` can spread `backoff.failure()`; the
 * retry information itself is served by `/api/health` (`getEngineStatus()`).
 *
 * @param {{
 *   transport?: { kind: string, target: string },
 *   error?: string,
 *   at?: string,
 *   lastSuccessAt?: string | null,
 *   retryInMs?: number,
 *   attempts?: number,
 * }} [options]
 */
export function emptySnapshot({
  transport,
  error,
  at = new Date().toISOString(),
  lastSuccessAt = null,
  retryInMs = 0,
  attempts = 0,
} = {}) {
  // `retryInMs`/`attempts` document the retry state the caller recorded; they
  // deliberately do not appear in the snapshot (health carries them).
  void retryInMs;
  void attempts;

  const message = text(error, OFFLINE_ALERT);

  return {
    ok: false,
    error: message,
    generatedAt: at,
    transport,
    engine: {
      version: DASH,
      apiVersion: DASH,
      os: DASH,
      driver: DASH,
      cpus: 0,
      memTotal: 0,
      transport,
      online: false,
      lastSuccessAt,
      checkedAt: at,
    },
    counts: {
      containers: 0,
      running: 0,
      paused: 0,
      stopped: 0,
      images: 0,
      volumes: 0,
      projects: 0,
      activeProjects: 0,
      hibernatedProjects: 0,
    },
    usage: { cpu: 0, mem: 0, memLimit: 0, memPercent: 0 },
    disk: {
      images: 0,
      volumes: 0,
      containers: 0,
      buildCache: 0,
      reclaimableImages: 0,
      reclaimableCache: 0,
      scanning: false,
      scannedAt: null,
      total: 0,
      reclaimable: 0,
    },
    host: null,
    projects: [],
    standalone: [],
    kubernetes: [],
    alerts: [{ level: 'error', text: OFFLINE_ALERT }],
  };
}

/**
 * Bounded exponential retry: 5s, 10s, 20s, 30s, 30s, ...
 *
 *   - `shouldProbe(now?)`   true once the current window has elapsed (always
 *                           true before the first failure)
 *   - `failure(now?)`       records a failed probe and returns `{ retryInMs, attempts }`
 *   - `success()`           resets attempts, retryInMs and the window
 *   - `snapshot(now?)`      read-only `{ attempts, retryInMs, nextProbeAt }`
 *
 * `now` is injectable so tests can drive the clock instead of sleeping.
 */
export function createBackoff({ baseMs = 5000, maxMs = 30000, now = () => Date.now() } = {}) {
  let attempts = 0;
  let retryInMs = 0;
  let nextProbeAt = 0;

  const delayFor = (count) => Math.min(maxMs, baseMs * 2 ** Math.max(0, count - 1));

  return {
    shouldProbe(nowMs = now()) {
      return attempts === 0 || nowMs >= nextProbeAt;
    },
    failure(nowMs = now()) {
      attempts += 1;
      retryInMs = delayFor(attempts);
      nextProbeAt = nowMs + retryInMs;
      return { retryInMs, attempts };
    },
    success() {
      attempts = 0;
      retryInMs = 0;
      nextProbeAt = 0;
      return { retryInMs, attempts };
    },
    snapshot(nowMs = now()) {
      return {
        attempts,
        retryInMs: attempts === 0 ? 0 : Math.max(0, nextProbeAt - nowMs),
        nextProbeAt,
      };
    },
  };
}

/**
 * `GET /api/health` payload. Pure so the online and offline branches are both
 * unit-testable without an engine: `state.js` passes `getEngineStatus()` and
 * the route passes the result straight through.
 *
 * Truthfulness rules: `error` is null while the engine is online, `retryInMs`
 * is 0 once it is back (there is nothing to retry).
 */
export function buildHealth({ pid, uptime, transport, engine } = {}) {
  const online = Boolean(engine && engine.online);
  const retryInMs = Number.isFinite(engine && engine.retryInMs) ? engine.retryInMs : 0;
  const attempts = Number.isFinite(engine && engine.attempts) ? engine.attempts : 0;

  return {
    ok: true,
    pid,
    uptime,
    transport,
    engine: {
      online,
      lastSuccessAt: (engine && engine.lastSuccessAt) ?? null,
      checkedAt: (engine && engine.checkedAt) ?? null,
      error: (engine && engine.error) ?? null,
      retryInMs: online ? 0 : retryInMs,
      attempts: online ? 0 : attempts,
    },
  };
}
