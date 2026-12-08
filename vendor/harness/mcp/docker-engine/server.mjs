#!/usr/bin/env node
/**
 * DockerEngine MCP server (local, stdio).
 *
 * Exposes the projects-manager backend as MCP tools: direct Docker Engine
 * API access over the platform pipe/socket (never CLI scraping), Compose
 * label project discovery, infra-ordered project start/stop/restart,
 * validated container mutations, background `system df` accounting, and
 * kind/kubectl readers with TTL caches.
 *
 * Protocol: MCP JSON-RPC 2.0 over stdin/stdout, one message per line.
 * stdout carries protocol only; diagnostics go to stderr.
 * Zero dependencies: Node >= 20 stdlib only.
 */
import { describeTransport } from './lib/client.js';
import {
  getState,
  refreshState,
  invalidateState,
  getEngineStatus,
} from './lib/state.js';
import { buildHealth } from './lib/offline.js';
import { projectAction } from './lib/actions.js';
import { containerService } from './lib/containers.js';
import { diskSnapshot, primeDiskUsage } from './lib/disk.js';
import { queryCluster } from './lib/kubernetes.js';

const SERVER_NAME = 'docker-engine';
const SERVER_VERSION = '1.0.0';
const MAX_DISK_WAIT_MS = 170_000;

function reqString(args, field) {
  const value = args ? args[field] : undefined;
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${field} is required and must be a non-empty string`);
  }
  return value.trim();
}

function optBool(args, field) {
  const value = args ? args[field] : undefined;
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw new Error(`${field} must be a boolean`);
  return value;
}

const json = (value) => JSON.stringify(value, null, 2);

function allContainers(snapshot) {
  const fromProjects = (snapshot.projects || []).flatMap((p) => p.containers || []);
  return [...fromProjects, ...(snapshot.standalone || [])];
}

async function toolHealth() {
  // First call in a fresh process: build one snapshot so the reported
  // truth is observed, not assumed. Later calls are cache reads only.
  if (getEngineStatus().checkedAt === null) {
    await refreshState().catch(() => {});
  }
  return json(
    buildHealth({
      pid: process.pid,
      uptime: Math.round(process.uptime()),
      transport: describeTransport(),
      engine: getEngineStatus(),
    }),
  );
}

async function toolSnapshot(args) {
  const force = optBool(args, 'force_refresh');
  const snapshot = force ? await refreshState({ force: true }) : await getState();
  return json(snapshot);
}

async function toolProjects(args) {
  const force = optBool(args, 'force_refresh');
  const snapshot = force ? await refreshState({ force: true }) : await getState();
  if (!snapshot.ok) return json(snapshot);
  return json({
    ok: true,
    generatedAt: snapshot.generatedAt,
    engine: snapshot.engine,
    projects: (snapshot.projects || []).map((p) => ({
      name: p.name,
      state: p.state,
      workingDir: p.workingDir,
      configFiles: p.configFiles,
      git: p.git,
      cpu: p.cpu,
      mem: p.mem,
      memLimit: p.memLimit,
      ports: p.ports,
      links: p.links,
      disk: p.disk,
      counts: {
        containers: (p.containers || []).length,
        images: (p.images || []).length,
        volumes: (p.volumes || []).length,
      },
      containers: (p.containers || []).map((c) => c.name),
    })),
    standaloneCount: (snapshot.standalone || []).length,
  });
}

async function toolContainers(args) {
  const force = optBool(args, 'force_refresh');
  const project = args && typeof args.project === 'string' && args.project.trim()
    ? args.project.trim()
    : null;
  const kindCluster = args && typeof args.kind_cluster === 'string' && args.kind_cluster.trim()
    ? args.kind_cluster.trim()
    : null;
  const snapshot = force ? await refreshState({ force: true }) : await getState();
  if (!snapshot.ok) return json(snapshot);
  let containers = allContainers(snapshot);
  if (project) containers = containers.filter((c) => c.project === project);
  if (kindCluster) containers = containers.filter((c) => c.kindCluster === kindCluster);
  return json({
    ok: true,
    generatedAt: snapshot.generatedAt,
    count: containers.length,
    containers,
  });
}

async function toolDiskUsage(args) {
  const wait = optBool(args, 'wait_for_scan');
  if (wait) {
    let waitMs = MAX_DISK_WAIT_MS;
    if (args && args.wait_timeout_ms !== undefined) {
      const n = Number(args.wait_timeout_ms);
      if (!Number.isInteger(n) || n < 0) throw new Error('wait_timeout_ms must be a non-negative integer');
      waitMs = Math.min(n, MAX_DISK_WAIT_MS);
    }
    await Promise.race([
      primeDiskUsage().catch(() => null),
      new Promise((resolve) => setTimeout(resolve, waitMs)),
    ]);
  } else {
    primeDiskUsage().catch(() => {});
  }
  const df = diskSnapshot();
  if (!df) {
    return json({
      ok: true,
      scanning: true,
      scannedAt: null,
      note: 'First system-df scan still running (can take ~150s on Docker Desktop). Image totals from /images/json are in docker_snapshot; retry this tool when scannedAt is set.',
    });
  }
  const volumes = [...df.volumes.entries()]
    .map(([name, usage]) => ({ name, size: usage.size, refs: usage.refs }))
    .sort((a, b) => b.size - a.size);
  const volumeBytes = volumes.reduce((sum, v) => sum + v.size, 0);
  return json({
    ok: true,
    scanning: false,
    scannedAt: df.at,
    images: df.images,
    volumes: volumeBytes,
    containers: df.containers,
    buildCache: df.buildCache,
    reclaimableImages: df.unusedImages,
    reclaimableCache: df.reclaimableCache,
    buildCacheLayers: df.buildCacheLayers,
    total: df.images + volumeBytes + df.containers + df.buildCache,
    reclaimable: df.unusedImages + df.reclaimableCache,
    volumeSizes: volumes,
  });
}

async function toolKubernetes(args) {
  const force = optBool(args, 'force_refresh');
  const context = args && typeof args.context === 'string' && args.context.trim()
    ? args.context.trim()
    : null;
  if (context) {
    const result = await queryCluster(context, { force });
    return json({ ok: true, context, ...result });
  }
  const snapshot = force ? await refreshState({ force: true }) : await getState();
  return json({ ok: snapshot.ok, generatedAt: snapshot.generatedAt, kubernetes: snapshot.kubernetes || [] });
}

const PROJECT_ACTIONS = new Set(['start', 'stop', 'restart']);
const CONTAINER_ACTIONS = new Set(['start', 'stop', 'restart', 'pause', 'unpause']);

async function toolProjectAction(args) {
  const project = reqString(args, 'project');
  const action = reqString(args, 'action');
  if (!PROJECT_ACTIONS.has(action)) {
    throw new Error(`action must be one of: ${[...PROJECT_ACTIONS].join(', ')}`);
  }
  const result = await projectAction(project, action);
  invalidateState();
  return { text: json(result), isError: result.ok === false };
}

async function toolContainerAction(args) {
  const container = reqString(args, 'container');
  const action = reqString(args, 'action');
  if (!CONTAINER_ACTIONS.has(action)) {
    throw new Error(`action must be one of: ${[...CONTAINER_ACTIONS].join(', ')}`);
  }
  let result;
  if (action === 'start') result = await containerService.start(container);
  else if (action === 'pause') result = await containerService.pause(container);
  else if (action === 'unpause') result = await containerService.unpause(container);
  else {
    const t = args && args.timeout_seconds !== undefined ? args.timeout_seconds : undefined;
    if (t !== undefined && (!Number.isInteger(t) || t < 1 || t > 60)) {
      throw new Error('timeout_seconds must be an integer between 1 and 60');
    }
    result = await containerService[action](container, t);
  }
  if (result.ok) invalidateState();
  return { text: json(result), isError: result.ok === false };
}

async function toolContainerRename(args) {
  const container = reqString(args, 'container');
  const name = reqString(args, 'name');
  const result = await containerService.rename(container, name);
  if (result.ok) invalidateState();
  return { text: json(result), isError: result.ok === false };
}

async function toolContainerUpdate(args) {
  const container = reqString(args, 'container');
  const patch = args ? args.patch : undefined;
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('patch is required and must be an object');
  }
  const result = await containerService.update(container, patch);
  if (result.ok) invalidateState();
  return { text: json(result), isError: result.ok === false };
}

const TOOLS = [
  {
    name: 'docker_engine_health',
    description:
      'Cached Docker engine reachability (transport, online, lastSuccessAt, error, retryInMs, attempts). Never probes after the first build; engine down returns online:false in a complete health shape, not an error.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'docker_snapshot',
    description:
      'Full live snapshot built by the projects-manager backend: engine, counts, usage, disk, host, Compose projects (containers/images/volumes/ports/git), standalone containers, kind clusters, alerts. When the engine is unreachable the same complete shape is returned with ok:false and zeroed counts.',
    inputSchema: {
      type: 'object',
      properties: {
        force_refresh: {
          type: 'boolean',
          description: 'Bypass caches/backoff and rebuild now (default false: serve cached snapshot, rebuild in background when stale).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'docker_projects',
    description:
      'Lightweight Compose project list derived from the snapshot: name, state (running/paused/hibernated), workingDir, configFiles, git branch/sha/package, cpu/mem, ports/links, disk footprint (shared images charged once), and container names. Projects are discovered live from com.docker.compose.project labels — no hardcoded list.',
    inputSchema: {
      type: 'object',
      properties: {
        force_refresh: { type: 'boolean', description: 'Bypass the snapshot cache and rebuild now.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'docker_containers',
    description:
      'All containers (Compose project containers plus standalone/kind nodes) with state, health, image, ports, mounts, networks, and sampled cpu/mem. Optional exact filters: project (Compose project name) and kind_cluster.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Only containers in this Compose project.' },
        kind_cluster: { type: 'string', description: 'Only kind node containers of this cluster.' },
        force_refresh: { type: 'boolean', description: 'Bypass the snapshot cache and rebuild now.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'docker_disk_usage',
    description:
      'True disk accounting from the background system-df scan: LayersSize image total (shared layers once), per-volume sizes, container writable layers, build cache, and reclaimable amounts (unused images Size-SharedSize, not-InUse cache). The scan can take ~150s; by default this returns immediately with scanning:true and starts the scan. wait_for_scan optionally waits (capped 170s).',
    inputSchema: {
      type: 'object',
      properties: {
        wait_for_scan: { type: 'boolean', description: 'Wait for the in-flight/first scan to finish (default false).' },
        wait_timeout_ms: { type: 'integer', minimum: 0, maximum: 170000, description: 'Cap for wait_for_scan in ms (default 170000).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'docker_kubernetes',
    description:
      'kind/kubectl view: with no context, all clusters found from io.x-k8s.kind.cluster labels plus the active context (nodes, pods, ready/running counts, restarts, cpu/mem, links). With context, reads that one kubectl context (TTL-cached 15s; force_refresh bypasses).',
    inputSchema: {
      type: 'object',
      properties: {
        context: { type: 'string', description: 'Single kubectl context to read, e.g. kind-my-cluster.' },
        force_refresh: { type: 'boolean', description: 'Bypass the 15s/60s kubectl caches.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'docker_project_action',
    description:
      'Start, stop, or restart EVERY container of one Compose project, ordered infra-first on start/restart and apps-first on stop (postgres/mysql/redis/... detected by service or container name). Stop uses t=10. Volumes and images are never touched. Confirm with the user before calling.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Compose project name (com.docker.compose.project label).' },
        action: { type: 'string', enum: ['start', 'stop', 'restart'] },
      },
      required: ['project', 'action'],
      additionalProperties: false,
    },
  },
  {
    name: 'docker_container_action',
    description:
      'Start/stop/restart/pause/unpause one container (id, name, or unambiguous prefix). 304 already-in-state is success (changed:false). Confirm with the user before calling.',
    inputSchema: {
      type: 'object',
      properties: {
        container: { type: 'string', description: 'Container id, name, or prefix.' },
        action: { type: 'string', enum: ['start', 'stop', 'restart', 'pause', 'unpause'] },
        timeout_seconds: { type: 'integer', minimum: 1, maximum: 60, description: 'Stop/restart signal timeout t (default 10).' },
      },
      required: ['container', 'action'],
      additionalProperties: false,
    },
  },
  {
    name: 'docker_container_rename',
    description:
      'Rename one container with full validation (2-128 chars, charset, no "..", unchanged-name and name-conflict checks). Renaming does NOT rewrite Compose labels or container-number; the canonical project-service-1 name returns only after a recreate. Confirm with the user before calling.',
    inputSchema: {
      type: 'object',
      properties: {
        container: { type: 'string', description: 'Container id, name, or prefix.' },
        name: { type: 'string', description: 'New container name.' },
      },
      required: ['container', 'name'],
      additionalProperties: false,
    },
  },
  {
    name: 'docker_container_update',
    description:
      'Live-update one container resources/restart policy via the Engine update endpoint. Allowlist only: memory, memorySwap, memoryReservation, nanoCpus, cpuShares, cpuPeriod, cpuQuota, cpusetCpus, pidsLimit, restartPolicy{name,MaximumRetryCount}. Zero means unchanged in Docker (limits cannot be cleared this way). Confirm with the user before calling.',
    inputSchema: {
      type: 'object',
      properties: {
        container: { type: 'string', description: 'Container id, name, or prefix.' },
        patch: {
          type: 'object',
          description: 'Allowlisted fields only (see tool description). Unknown fields are rejected with 400.',
          additionalProperties: true,
        },
      },
      required: ['container', 'patch'],
      additionalProperties: false,
    },
  },
];

async function callTool(name, args) {
  switch (name) {
    case 'docker_engine_health':
      return { text: await toolHealth(), isError: false };
    case 'docker_snapshot':
      return { text: await toolSnapshot(args), isError: false };
    case 'docker_projects':
      return { text: await toolProjects(args), isError: false };
    case 'docker_containers':
      return { text: await toolContainers(args), isError: false };
    case 'docker_disk_usage':
      return { text: await toolDiskUsage(args), isError: false };
    case 'docker_kubernetes':
      return { text: await toolKubernetes(args), isError: false };
    case 'docker_project_action':
      return toolProjectAction(args);
    case 'docker_container_action':
      return toolContainerAction(args);
    case 'docker_container_rename':
      return toolContainerRename(args);
    case 'docker_container_update':
      return toolContainerUpdate(args);
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendError(reqId, code, message) {
  send({ jsonrpc: '2.0', id: reqId, error: { code, message } });
}

async function handle(message) {
  const method = message.method;
  const reqId = message.id;
  const params = message.params || {};

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: reqId,
      result: {
        protocolVersion: params.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, title: 'DockerEngine', version: SERVER_VERSION },
      },
    });
    return;
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
  if (method === 'ping') {
    send({ jsonrpc: '2.0', id: reqId, result: {} });
    return;
  }
  if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id: reqId, result: { tools: TOOLS } });
    return;
  }
  if (method === 'tools/call') {
    const name = params.name || '';
    const args = params.arguments || {};
    try {
      const { text, isError } = await callTool(name, args);
      send({
        jsonrpc: '2.0',
        id: reqId,
        result: { content: [{ type: 'text', text }], isError: Boolean(isError) },
      });
    } catch (error) {
      send({
        jsonrpc: '2.0',
        id: reqId,
        result: {
          content: [{ type: 'text', text: `DockerEngine error: ${error.message}` }],
          isError: true,
        },
      });
    }
    return;
  }
  if (reqId !== undefined && reqId !== null) {
    sendError(reqId, -32601, `method not found: ${method}`);
  }
}

// Line-delimited JSON-RPC over stdio. Lines are processed strictly in
// order (one in-flight tool call at a time) so responses never interleave
// and a slow snapshot build cannot reorder results.
let queue = Promise.resolve();
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    queue = queue.then(async () => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (!message || typeof message !== 'object') return;
      try {
        await handle(message);
      } catch (error) {
        if (message.id !== undefined && message.id !== null) {
          sendError(message.id, -32603, `internal error: ${error.message}`);
        }
      }
    });
  }
});
process.stdin.on('end', () => {
  queue.finally(() => process.exit(0));
});
