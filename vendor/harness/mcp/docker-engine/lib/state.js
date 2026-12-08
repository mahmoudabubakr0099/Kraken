import { getJson, describeTransport } from './client.js';
import { parseStats } from './stats.js';
import { composeProject, kindCluster, normalizeImage, containerName, labelsOf } from './normalize.js';
import { currentContext, queryCluster } from './kubernetes.js';
import { hostInfo } from './host.js';
import { repoInfo } from './repo.js';
import { diskSnapshot, primeDiskUsage } from './disk.js';
import { emptySnapshot, createBackoff } from './offline.js';

/**
 * The snapshot must never make a caller wait on a slow engine call, so the
 * server keeps one live snapshot and rebuilds it in the background. A poll
 * gets the latest snapshot instantly and nudges a rebuild when it is older
 * than REFRESH_MS.
 *
 * Cache contract:
 *   - `latest` is trusted only while `builtAt` is set and younger than
 *     REFRESH_MS; otherwise a poll may serve it while a rebuild runs.
 *   - `invalidateState()` is called after every successful mutation. It clears
 *     `builtAt` (so the very next `getState()` rebuilds and awaits a snapshot
 *     taken after the mutation) and bumps `generation` (so a build that started
 *     before the mutation is never published, even if it finishes later).
 *   - Invalidation is synchronous and side-effect free: it never contacts the
 *     engine itself and is safe to call from a failed request path.
 *   - While the engine is absent, `latest` is a COMPLETE offline snapshot (see
 *     offline.js) and rebuilds follow a bounded 5s/10s/20s/30s backoff so
 *     a stopped engine costs nothing. A forced refresh (`{ force: true }`,
 *     the MCP `force_refresh`) bypasses that window; a successful build
 *     resets it.
 */
const REFRESH_MS = 4000;

// First contact is the cheap `/version` probe. When the pipe/socket is absent
// it must fail fast: host disk, `docker system df` and kubectl are all skipped.
const PROBE_TIMEOUT_MS = 2500;

let latest = null;
let builtAt = 0;
let building = null;
let buildingGeneration = -1;
let generation = 0;

// Truthfulness for /api/health: what we last saw, and whether it is still true.
let lastSuccessAt = null;
let lastError = null;

const backoff = createBackoff();

function publish(state) {
  latest = state;
  builtAt = Date.now();
  return state;
}

/**
 * Rebuild the snapshot.
 *
 * Ordinary callers (`getState`, the legacy 4s interval) keep the cached
 * semantics: inside the offline window they get the cached snapshot and no
 * engine call happens. `{ force: true }` (the Retry button / `?refresh=1`)
 * waits out any in-flight build and probes immediately.
 */
export function refreshState(options = {}) {
  const force = options.force === true;

  if (building) {
    // A forced refresh must not resolve with the build that was already running:
    // the caller asked to probe NOW, so wait for it and rebuild.
    if (force) return building.catch(() => {}).then(() => refreshState({ force: true }));
    // If the in-flight build predates the last mutation its data is stale, so
    // wait for it and then rebuild from the current engine.
    if (buildingGeneration !== generation) return building.catch(() => {}).then(() => refreshState());
    return building;
  }

  // Known offline, still inside the backoff window: do not touch the engine.
  if (!force && latest && latest.ok === false && !backoff.shouldProbe()) {
    return Promise.resolve(latest);
  }

  const buildGeneration = generation;

  building = buildState()
    .then((state) => {
      lastSuccessAt = state.generatedAt || new Date().toISOString();
      lastError = null;
      backoff.success();
      return buildGeneration === generation ? publish(state) : state;
    })
    .catch((error) => {
      const message = error && error.message ? String(error.message) : 'Docker engine is not reachable';
      lastError = message;
      const offline = emptySnapshot({
        transport: describeTransport(),
        error: message,
        lastSuccessAt,
        ...backoff.failure(),
      });
      return buildGeneration === generation ? publish(offline) : latest || offline;
    })
    .finally(() => {
      building = null;
      buildingGeneration = -1;
    });

  buildingGeneration = buildGeneration;
  return building;
}

export function getState() {
  // An invalidated cache (builtAt === 0) must be rebuilt before answering, so a
  // mutation is reflected by the very next poll instead of up to REFRESH_MS later.
  if (!latest || builtAt === 0) return refreshState();
  // Offline and still inside the backoff window: answer instantly, no probe.
  if (latest.ok === false && !backoff.shouldProbe()) return Promise.resolve(latest);
  if (Date.now() - builtAt > REFRESH_MS) refreshState().catch(() => {});
  return Promise.resolve(latest);
}

/**
 * Cached engine reachability for /api/health. Never contacts the engine: it
 * reports what the last build observed plus the current retry countdown.
 */
export function getEngineStatus() {
  const online = Boolean(latest && latest.ok);
  const status = backoff.snapshot();
  return {
    online,
    checkedAt: (latest && latest.generatedAt) || null,
    lastSuccessAt,
    error: online ? null : lastError,
    retryInMs: online ? 0 : status.retryInMs,
    attempts: status.attempts,
  };
}

export const invalidateState = () => {
  generation += 1;
  builtAt = 0;
};

const STATE_ORDER = { running: 0, paused: 1, hibernated: 2, empty: 3 };

function mapContainer(raw, stats) {
  const labels = labelsOf(raw);
  const status = raw.Status || '';
  return {
    id: raw.Id,
    shortId: raw.Id.slice(0, 12),
    name: containerName(raw),
    image: raw.Image,
    imageId: raw.ImageID,
    state: raw.State,
    status,
    health: /\(healthy\)/.test(status) ? 'healthy' : /\(unhealthy\)/.test(status) ? 'unhealthy' : null,
    created: (raw.Created || 0) * 1000,
    project: composeProject(raw),
    service: labels['com.docker.compose.service'] || null,
    kindCluster: kindCluster(raw),
    ports: (raw.Ports || [])
      .filter((port) => port.PublicPort)
      .map((port) => ({
        host: port.PublicPort,
        container: port.PrivatePort,
        proto: port.Type || 'tcp',
        ip: port.IP || '0.0.0.0',
      })),
    mounts: (raw.Mounts || []).map((mount) => ({
      type: mount.Type,
      name: mount.Name || mount.Source,
      destination: mount.Destination,
      rw: Boolean(mount.RW),
    })),
    networks: Object.keys(raw.NetworkSettings?.Networks || {}),
    cpu: stats.cpu,
    mem: stats.mem,
    memLimit: stats.memLimit,
    sampled: stats.sampled,
  };
}

async function buildState() {
  // Probe the engine before anything else. Host disk (PowerShell), the slow
  // `docker system df` scan and kubectl are all pointless when it is absent,
  // and each one spawns a child process. A stopped engine therefore costs one
  // failed HTTP request and nothing more.
  const version = await getJson('/version', { timeout: PROBE_TIMEOUT_MS });

  const hostPromise = hostInfo().catch(() => null);

  // Disk accounting is slow (see disk.js) and never awaited here.
  primeDiskUsage().catch(() => {});
  const df = diskSnapshot();

  const [info, containersRaw, volumesRaw, imagesRaw] = await Promise.all([
    getJson('/info', { timeout: 8000 }),
    getJson('/containers/json?all=1', { timeout: 12000 }),
    getJson('/volumes', { timeout: 10000 }).catch(() => ({ Volumes: [] })),
    getJson('/images/json?all=1', { timeout: 12000 }).catch(() => []),
  ]);

  // Live samples for running containers only. A failed sample degrades to 0
  // instead of failing the whole dashboard.
  const statsById = new Map();
  await Promise.all(
    containersRaw
      .filter((container) => container.State === 'running')
      .map(async (container) => {
        try {
          const sample = await getJson(
            `/containers/${container.Id}/stats?stream=false&one-shot=true`,
            { timeout: 5000 },
          );
          statsById.set(container.Id, parseStats(sample));
        } catch {
          statsById.set(container.Id, { cpu: 0, mem: 0, memLimit: 0, sampled: false });
        }
      }),
  );

  const containers = containersRaw.map((raw) =>
    mapContainer(raw, statsById.get(raw.Id) || { cpu: 0, mem: 0, memLimit: 0, sampled: false }),
  );

  // ---------------------------------------------------------------- images
  const usedImageIds = new Set(containersRaw.map((container) => container.ImageID));
  const usedImageTags = new Set(containersRaw.map((container) => normalizeImage(container.Image)));

  const images = (imagesRaw || []).map((image) => ({
    id: image.Id,
    shortId: image.Id.replace(/^sha256:/, '').slice(0, 12),
    tags: (image.RepoTags || []).filter((tag) => tag && tag !== '<none>:<none>'),
    size: image.Size || 0,
    project: (image.Labels || {})['com.docker.compose.project'] || null,
    used: usedImageIds.has(image.Id) || (image.RepoTags || []).some((tag) => usedImageTags.has(tag)),
    created: (image.Created || 0) * 1000,
  }));

  const imageById = new Map(images.map((image) => [image.id, image]));
  const imageByTag = new Map();
  for (const image of images) for (const tag of image.tags) imageByTag.set(tag, image);

  // --------------------------------------------------------------- volumes
  const volumeSizes = new Map();
  for (const [name, usage] of df?.volumes || []) {
    volumeSizes.set(name, usage);
  }

  const volumes = ((volumesRaw && volumesRaw.Volumes) || []).map((volume) => {
    const usage = volumeSizes.get(volume.Name) || { size: 0, refs: 0 };
    return {
      name: volume.Name,
      driver: volume.Driver,
      project: (volume.Labels || {})['com.docker.compose.project'] || null,
      created: volume.CreatedAt,
      size: usage.size,
      refs: usage.refs,
    };
  });

  // -------------------------------------------------------------- projects
  const projectMap = new Map();
  const ensure = (name) => {
    if (!projectMap.has(name)) {
      projectMap.set(name, { name, containers: [], images: [], volumes: [], workingDir: null, configFiles: [] });
    }
    return projectMap.get(name);
  };

  for (const container of containers) if (container.project) ensure(container.project).containers.push(container);

  for (const raw of containersRaw) {
    const labels = labelsOf(raw);
    const name = labels['com.docker.compose.project'];
    if (!name) continue;
    const project = ensure(name);
    if (!project.workingDir && labels['com.docker.compose.project.working_dir']) {
      project.workingDir = labels['com.docker.compose.project.working_dir'];
    }
    if (!project.configFiles.length && labels['com.docker.compose.project.config_files']) {
      project.configFiles = labels['com.docker.compose.project.config_files']
        .split(',')
        .map((file) => file.trim())
        .filter(Boolean);
    }
  }

  for (const volume of volumes) if (volume.project) ensure(volume.project).volumes.push(volume);

  for (const project of projectMap.values()) {
    const seen = new Set();
    for (const container of project.containers) {
      const image = imageById.get(container.imageId) || imageByTag.get(normalizeImage(container.image));
      const key = image ? image.id : container.imageId || container.image;
      if (seen.has(key)) continue;
      seen.add(key);
      project.images.push(image || {
        id: container.imageId || container.image,
        shortId: (container.imageId || container.image).replace(/^sha256:/, '').slice(0, 12),
        tags: [container.image],
        size: 0,
        project: project.name,
        used: true,
        created: 0,
      });
    }
    for (const image of images) {
      if (image.project === project.name && !seen.has(image.id)) {
        seen.add(image.id);
        project.images.push(image);
      }
    }
  }

  // Images shared by several projects are not charged twice.
  const imageOwners = new Map();
  for (const project of projectMap.values()) {
    for (const image of project.images) {
      if (!imageOwners.has(image.id)) imageOwners.set(image.id, new Set());
      imageOwners.get(image.id).add(project.name);
    }
  }

  const projects = [...projectMap.values()]
    .map((project) => {
      const running = project.containers.filter((container) => container.state === 'running').length;
      const paused = project.containers.filter((container) => container.state === 'paused').length;
      const state = running ? 'running' : paused ? 'paused' : project.containers.length ? 'hibernated' : 'empty';

      const mem = project.containers.reduce((sum, container) => sum + (container.mem || 0), 0);
      const memLimit = project.containers.reduce((sum, container) => sum + (container.memLimit || 0), 0);
      const cpu = Math.round(project.containers.reduce((sum, container) => sum + (container.cpu || 0), 0) * 10) / 10;

      const ports = new Set();
      const links = new Set();
      for (const container of project.containers) {
        for (const port of container.ports) {
          ports.add(`${port.host}:${port.container}/${port.proto}`);
          if (port.proto === 'tcp') links.add(`http://localhost:${port.host}`);
        }
      }

      const ownImages = project.images.filter((image) => (imageOwners.get(image.id)?.size || 0) === 1);
      const sharedImages = project.images.filter((image) => (imageOwners.get(image.id)?.size || 0) > 1);
      const volumeBytes = project.volumes.reduce((sum, volume) => sum + (volume.size || 0), 0);
      const imageBytes = ownImages.reduce((sum, image) => sum + (image.size || 0), 0);

      return {
        name: project.name,
        state,
        workingDir: project.workingDir,
        configFiles: project.configFiles,
        git: project.workingDir ? repoInfo(project.workingDir) : null,
        cpu,
        mem,
        memLimit,
        containers: [...project.containers].sort((a, b) => a.name.localeCompare(b.name)),
        images: [...project.images].sort((a, b) => (b.size || 0) - (a.size || 0)),
        volumes: [...project.volumes].sort((a, b) => (b.size || 0) - (a.size || 0)),
        ports: [...ports],
        links: [...links],
        disk: {
          volumes: volumeBytes,
          images: imageBytes,
          total: volumeBytes + imageBytes,
          sharedImages: sharedImages.length,
        },
      };
    })
    .sort((a, b) => (STATE_ORDER[a.state] - STATE_ORDER[b.state]) || a.name.localeCompare(b.name));

  // ------------------------------------------------------------ kubernetes
  const kindNames = [...new Set(containers.filter((container) => container.kindCluster).map((c) => c.kindCluster))];
  const activeContext = await currentContext().catch(() => null);

  const contexts = new Map();
  for (const name of kindNames) {
    const context = `kind-${name}`;
    contexts.set(context, { name, context, current: context === activeContext });
  }
  if (activeContext && !contexts.has(activeContext)) {
    const name = activeContext.startsWith('kind-') ? activeContext.slice(5) : activeContext;
    contexts.set(activeContext, { name, context: activeContext, current: true });
  }

  const kubernetes = await Promise.all(
    [...contexts.values()].map(async (entry) => {
      const result = await queryCluster(entry.context);
      const nodeContainers = containers.filter((container) => container.kindCluster === entry.name);
      const controlPlane = nodeContainers.filter((container) => container.name.endsWith('control-plane'));
      return {
        ...entry,
        reachable: result.reachable,
        error: result.error,
        nodes: result.nodes,
        pods: result.pods,
        counts: {
          nodes: result.nodes.length,
          readyNodes: result.nodes.filter((node) => node.ready).length,
          pods: result.pods.length,
          runningPods: result.pods.filter((pod) => pod.phase === 'Running').length,
          restarts: result.pods.reduce((sum, pod) => sum + (pod.restarts || 0), 0),
        },
        cpu: Math.round(nodeContainers.reduce((sum, container) => sum + (container.cpu || 0), 0) * 10) / 10,
        mem: nodeContainers.reduce((sum, container) => sum + (container.mem || 0), 0),
        links: [...new Set(
          controlPlane
            .flatMap((container) => container.ports)
            .filter((port) => port.proto === 'tcp')
            .map((port) => `http://localhost:${port.host}`),
        )],
      };
    }),
  );

  kubernetes.sort((a, b) => Number(b.current) - Number(a.current) || a.name.localeCompare(b.name));

  // ------------------------------------------------------------------ disk
  const disk = {
    images: df?.images ?? 0,
    volumes: volumes.reduce((sum, volume) => sum + (volume.size || 0), 0),
    containers: df?.containers || 0,
    buildCache: df?.buildCache || 0,
    reclaimableImages: df?.unusedImages || 0,
    reclaimableCache: df?.reclaimableCache || 0,
    // true while the first slow scan has not completed yet
    scanning: !df,
    scannedAt: df?.at || null,
  };
  disk.total = disk.images + disk.volumes + disk.containers + disk.buildCache;
  disk.reclaimable = disk.reclaimableImages + disk.reclaimableCache;

  // ---------------------------------------------------------------- totals
  const runningContainers = containers.filter((container) => container.state === 'running');
  const usage = {
    cpu: Math.round(runningContainers.reduce((sum, container) => sum + (container.cpu || 0), 0) * 10) / 10,
    mem: runningContainers.reduce((sum, container) => sum + (container.mem || 0), 0),
    memLimit: info.MemTotal || 0,
  };
  usage.memPercent = usage.memLimit ? Math.round((usage.mem / usage.memLimit) * 1000) / 10 : 0;

  const counts = {
    containers: containers.length,
    running: runningContainers.length,
    paused: containers.filter((container) => container.state === 'paused').length,
    stopped: containers.filter((container) => container.state !== 'running' && container.state !== 'paused').length,
    images: images.length,
    volumes: volumes.length,
    projects: projects.length,
    activeProjects: projects.filter((project) => project.state === 'running').length,
    hibernatedProjects: projects.filter((project) => project.state === 'hibernated').length,
  };

  const alerts = [];
  for (const container of containers) {
    if (container.health === 'unhealthy') alerts.push({ level: 'warn', text: `${container.name} reports unhealthy` });
    if (container.state === 'restarting') alerts.push({ level: 'warn', text: `${container.name} is stuck restarting` });
  }
  for (const cluster of kubernetes) {
    if (!cluster.reachable) alerts.push({ level: 'error', text: `Kubernetes context ${cluster.context} is unreachable` });
  }

  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    engine: {
      version: version.Version,
      apiVersion: version.ApiVersion,
      os: info.OperatingSystem,
      driver: info.Driver,
      cpus: info.NCPU,
      memTotal: info.MemTotal,
      transport: describeTransport(),
      // Explicit on both branches so consumers can read `engine.online`
      // without knowing which snapshot they hold (offline: server/offline.js).
      online: true,
    },
    counts,
    usage,
    disk,
    host: await hostPromise,
    projects,
    // Every container without a Compose project is enumerated here, including
    // the kind node containers. `counts.containers` counts all containers, so
    // `projects[*].containers + standalone` must be able to account for every
    // counted container (kind clusters still get their own `/kubes` data).
    standalone: containers.filter((container) => !container.project),
    kubernetes,
    alerts,
  };
}
