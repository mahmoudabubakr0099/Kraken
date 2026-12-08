import { getJson } from './client.js';

/**
 * `docker system df` scans every layer and volume and can take minutes on
 * Docker Desktop (measured: ~149 s). It must never block a request, so it is
 * fetched in the background and refreshed on a long TTL. The dashboard shows
 * image sizes from /images/json immediately and fills in volume/container
 * totals once this lands.
 */
const TTL_MS = 10 * 60 * 1000;

let cache = { at: 0, value: null };
let building = null;

function load() {
  return getJson('/system/df', { timeout: 300000 }).then((df) => {
    const volumes = new Map();
    for (const volume of (df && df.Volumes) || []) {
      const usage = volume.UsageData || {};
      volumes.set(volume.Name, { size: usage.Size || 0, refs: usage.RefCount || 0 });
    }

    const buildCache = (df && df.BuildCache) || [];
    const imageList = (df && df.Images) || [];
    return {
      volumes,
      containers: ((df && df.Containers) || []).reduce((sum, item) => sum + (item.SizeRw || 0), 0),
      // LayersSize already counts shared layers once; summing per-image Size
      // would report nearly double the real footprint.
      images: (df && df.LayersSize) || 0,
      // Size - SharedSize is the space an unused image actually frees.
      unusedImages: imageList
        .filter((image) => (image.Containers || 0) === 0)
        .reduce((sum, image) => sum + Math.max(0, (image.Size || 0) - (image.SharedSize || 0)), 0),
      buildCache: buildCache.reduce((sum, layer) => sum + (layer.Size || 0), 0),
      reclaimableCache: buildCache
        .filter((layer) => !layer.InUse)
        .reduce((sum, layer) => sum + (layer.Size || 0), 0),
      buildCacheLayers: buildCache.length,
      at: new Date().toISOString(),
    };
  });
}

/** Kick a refresh if the cache is empty or stale. Never rejects for callers. */
export function primeDiskUsage() {
  if (building) return building;
  if (cache.value && Date.now() - cache.at < TTL_MS) return Promise.resolve(cache.value);

  building = load()
    .then((value) => {
      cache = { at: Date.now(), value };
      return value;
    })
    .catch((error) => {
      console.warn(`[docker-engine] docker system df failed: ${error.message}`);
      return cache.value;
    })
    .finally(() => {
      building = null;
    });

  return building;
}

/** Last successful scan, or null while the first one is still running. */
export const diskSnapshot = () => cache.value;
