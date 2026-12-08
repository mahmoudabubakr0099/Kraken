/**
 * Small TTL cache with in-flight de-duplication.
 * A rejected load is not cached, so the next caller retries.
 *
 * `now` is injectable so a test can drive the window with a fake clock instead
 * of waiting in real time; production callers keep the real clock (default).
 */
export function createCache(ttlMs, now = Date.now) {
  let at = 0;
  let value;
  let inflight;

  return {
    async get(loader, force = false) {
      if (!force && value !== undefined && now() - at < ttlMs) return value;
      if (inflight) return inflight;

      inflight = Promise.resolve()
        .then(loader)
        .then((next) => {
          value = next;
          at = now();
          return next;
        })
        .finally(() => {
          inflight = undefined;
        });

      return inflight;
    },
    invalidate() {
      at = 0;
      value = undefined;
    },
  };
}
