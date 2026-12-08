# Engine API backend (engine surface of the `Docker` MCP)

On 2026-12-07 the `projects-manager` dashboard was dismantled; its backend —
the part worth keeping — now lives as a local MCP server at
`~/.config/opencode/mcp/docker-engine/` (Node ≥20, stdlib only, zero
dependencies). This reference is the operating knowledge that came with it:
how to talk to the engine directly, what the numbers mean, and which
operations must never be wired to anything.

The `Docker` MCP is one facade over two surfaces. Its engine surface is the
local control plane: projects, containers, disk, kind clusters. Its gateway
surface is the Hub + docs + catalog. Use the engine tools first for "what is
running/where/what does it cost"; fall back to the CLI when you need something
it deliberately does not do (logs, exec, builds, prune).

## Transport: Engine HTTP API directly, never CLI scraping

The server speaks HTTP to the daemon over the platform socket:

| Environment | Transport |
|---|---|
| Windows, no `DOCKER_HOST` | named pipe `\\.\pipe\docker_engine` |
| Linux/WSL, no `DOCKER_HOST` | `unix:///var/run/docker.sock` |
| `DOCKER_HOST=tcp://host:port` | TCP (default port 2375) |
| `DOCKER_HOST=unix:///path` | unix socket |
| `DOCKER_HOST=npipe:////./pipe/docker_engine` | named pipe |

That buys independence from Docker Desktop: swap in a plain WSL engine and
only `DOCKER_HOST` changes. Requests are unversioned (`/containers/json`);
the daemon negotiates. Timeouts are ours, per call site (probe 2.5 s,
lists 8–12 s, start 60 s, stats sample 5 s).

## Discovery: labels are the source of truth

There is no project registry anywhere. Projects exist because Compose
stamped containers:

| Label | Meaning |
|---|---|
| `com.docker.compose.project` | project name (≠ folder name) |
| `com.docker.compose.project.working_dir` | the repo the stack belongs to |
| `com.docker.compose.project.config_files` | comma-separated compose files merged, in order |
| `com.docker.compose.service` | service within the file |
| `io.x-k8s.kind.cluster` | kind cluster this node container belongs to |

Grouping rules the backend enforces (and the CLI answers hide):

- A container with no Compose project is **standalone** — including kind
  node containers, which additionally surface as clusters. Project
  containers + standalone must account for every container the engine
  reports; if your grouping doesn't add up, you dropped kind nodes.
- Project state derives from its containers: any running → `running`,
  else any paused → `paused`, else any at all → `hibernated`.
- `working_dir`/`config_files` are read off whichever container carries
  them; git branch/sha (7-char, worktree-aware) and `package.json` name come
  from that directory, TTL-cached 60 s. Missing `.git` → `git: null`, never
  an error.
- Health is parsed from `Status`: `(healthy)` / `(unhealthy)`.

## Snapshot semantics: cached, generation-guarded, complete offline

`docker_snapshot` serves one background-built snapshot (rebuilds nudged
when older than 4 s). The contract that makes it safe:

- **Generation guard.** Every successful mutation calls `invalidateState()`:
  it clears the timestamp (next read rebuilds and awaits post-mutation
  state) and bumps a generation counter so a build that started *before*
  the mutation is never published, even if it finishes later.
- **Offline is a complete shape, not a partial error.** Engine down →
  the same top-level keys (`engine{online:false,…}`, zeroed `counts`,
  empty `projects`/`standalone`/`kubernetes`, one error alert). Consumers
  render without `undefined` guards. First contact is a cheap `/version`
  probe (2.5 s); on failure, host-disk/`system df`/kubectl are skipped
  entirely — a stopped engine costs one failed request.
- **Bounded backoff.** Failed probes retry at 5 s, 10 s, 20 s, 30 s, 30 s…
  (`force_refresh` bypasses). Success resets the ladder.
- **Health truthfulness.** `docker_engine_health` is a cache read — it
  reports what the last build observed (`online`, `lastSuccessAt`,
  `checkedAt`, `retryInMs`, `attempts`), with retry fields zeroed while
  online. It never claims reachability it didn't just observe.

## Disk accounting: three traps

`docker_disk_usage` (and the snapshot's `disk` block) follows the engine's
own arithmetic because naive sums lie:

1. **Image total is `LayersSize`, not Σ per-image `Size`.** Shared layers
   counted per-image nearly double the real footprint.
2. **Reclaimable images = Σ(`Size − SharedSize`) over images with
   `Containers === 0`** — the space that actually frees. Reclaimable build
   cache = layers with `!InUse`.
3. **Per-project image bytes charge shared images once.** An image used
   by two projects is reported under both but charged to neither's own
   total (`sharedImages` counts them). Per-volume sizes/refs come from the
   same scan's `UsageData`.

`GET /system/df` takes **~150 s** on Docker Desktop here. It therefore runs
in the background behind a 10-minute TTL and never blocks a snapshot:
until the first scan lands, `disk.scanning: true` and volume/container/cache
figures are the `/images/json` fallback. `wait_for_scan: true` waits
(capped at 170 s for MCP execution timeouts).

## Stats: what the CPU/memory numbers mean

One-shot samples only (`/containers/{id}/stats?stream=false&one-shot=true`);
a failed sample degrades that container to zeros, never the whole snapshot.

- **CPU %** = (Δcontainer cpu_usage / Δsystem_cpu_usage) × online_cpus × 100.
- **Memory** = `memory_stats.usage − cache` (fallback `inactive_file`) —
  real working set, page cache excluded. So per-container memory from
  The engine surface is *not* comparable to `vmmemWSL` (see `wsl2-memory.md`):
  the VM figure still holds reclaimable kernel cache on top.

## Ordered project actions

`docker_project_action` starts/stops/restarts **every** container of a
Compose project (found by label at call time), phased so dependencies
survive:

- **Start/restart:** infra first, then apps. **Stop:** apps first, then
  infra (`t=10`).
- Infra detection: service/container name matching
  `postgres|mysql|mariadb|mongo|redis|valkey|rabbit|minio|elastic|memcached|pgbouncer`
  (case-insensitive). Best-effort ordering, not a dependency graph — a
  `db` service named something else is treated as an app.
- Already-in-state containers are skipped (`skipped` count); a container
  that fails is collected in `errors` while the rest complete. Unknown
  project → 404-shaped result, unknown action → 400.
- **Volumes and images are never touched.** Stop only stops containers.

## Container mutations: verified engine behaviour

`docker_container_action` / `_rename` / `_update` wrap the service layer
with validation in front of the engine:

- **`304` is success.** Start on running / stop on stopped return 304 →
  reported `changed: false`, not an error. Restart has no 304 path.
- **No automatic retries** for restart/pause/unpause/rename/update — a
  retried rename after a timed-out success returns 400; a retried restart
  restarts twice. Retry GETs only, in your own workflow.
- **Rename** validates (2–128 chars, `[A-Za-z0-9_.-]`, no `..`), checks
  unchanged (400) and in-use (409) *before* POSTing. It changes the Docker
  name and DNS aliases immediately, but **Compose labels and
  container-number are immutable** — the canonical `project-service-1`
  name returns only after a recreate. Renaming a Compose container
  permanently diverges its name from the Compose model.
- **Update allowlist** (everything else 400s before any POST):
  `memory`, `memorySwap`, `memoryReservation`, `nanoCpus`, `cpuShares`,
  `cpuPeriod`, `cpuQuota`, `cpusetCpus`, `pidsLimit`,
  `restartPolicy{name∈no|always|unless-stopped|on-failure, MaximumRetryCount≤1000}`.
  Rules that matter: memory is 0 or ≥6 MiB; a memory-only raise that
  exceeds an existing swap limit is sent with Docker's default
  `memorySwap = 2 × memory` (explicit `memorySwap` always wins).
  **Zero means unchanged in Docker** — limits cannot be cleared via
  update; clearing requires a recreate. Updates apply live on running
  containers, stored-only on stopped ones.
- **409 conflicts come from the daemon** (nanoCpus vs cpuPeriod/cpuQuota
  family mixing, memory > existing swap, restart policy on `--rm`
  containers). Show the daemon message verbatim; do not retry.
- **Pause/unpause quirks:** pause requires running (else 409 client-side);
  unpause on a non-paused container returns daemon 500 "is not paused" on
  some versions — the service layer treats exactly that as benign
  `changed: false`.
- **404 means gone.** A container can vanish between list and action
  (Compose, Desktop restart). Report it and refresh; don't retry.
- Before stopping anything, respect restart policies: `always` /
  `unless-stopped` containers may come straight back.

### Changes that require a recreate (no API exists)

Env vars, published/exposed ports, bind mounts/volumes, image,
network mode, hostname, entrypoint/cmd, user/devices/sysctls are fixed at
create. Compose recreates on `com.docker.compose.config-hash` or image
digest change (`--force-recreate` always). Neither MCP offers recreate —
use Compose/CLI deliberately.

## Never exposed (hard rule, from the old dashboard's capabilities doc)

No deletion path exists in the engine surface — not behind a flag:

`DELETE /containers/{id}`, `/containers/prune`, `/volumes/prune`,
`DELETE /volumes/{name}`, `/images/prune`, `/networks/prune`,
`/build/prune`, `POST /containers/{id}/commit`, archive write endpoints,
`exec` create/start, attach-with-stdin.

Prunes are daemon-wide, unscoped, and irreversible; volume deletion is
silent Postgres/etcd data loss. If a task truly needs one, that's a human
at the CLI with the destructive-operations rules in `SKILL.md` — state
what disappears, get an explicit yes. (Stats-polling caveat for anything
you build yourself: never `stream=true` over npipe; every long-lived
stream holds a pipe connection until cancelled.)

## kind reads: cached kubectl

kind clusters are found from the `io.x-k8s.kind.cluster` container label;
nodes/pods come from `kubectl` in the matching `kind-*` context (plus the
active context). Spawning kubectl on every snapshot rebuild is waste, so:
current-context cached **60 s**, per-cluster node/pod reads **15 s**,
both in-flight de-duplicated, failures cached as plain unreachable values
for one TTL. `force_refresh` bypasses. A context that answers neither
nodes nor pods is reported `reachable: false` with the first error line —
it never breaks the snapshot. `docker_kubernetes` with a `context`
argument reads just that one.

## Failure modes

| Symptom | Cause / fix |
|---|---|
| `docker_snapshot` returns `ok:false`, complete zeroed shape | Engine unreachable. This is data, not a crash — start Docker Desktop if the task needs live state. |
| `docker_engine_health` shows `online:false` with growing `attempts` | Same, with the backoff ladder visible. `force_refresh` on snapshot probes immediately. |
| `docker_disk_usage` returns `scanning:true` | First 10-min-TTL `system df` scan still running (~150 s). Retry later or `wait_for_scan:true`. |
| `Docker` engine tools missing entirely | The engine child failed inside the facade. Check stderr `[docker-facade]` / `[engine]` lines and `mcp.servers.Docker` in `~/.config/opencode/opencode.jsonc`; it needs `node` on PATH (≥20) but **not** a running engine. |
| Gateway tools unavailable but engine tools fine | Normal split: the gateway launches containers so it needs Docker Desktop running; the engine surface is a stdio Node child and stays up to report the offline contract. |
| kubectl section empty/unreachable | kubectl missing or context dead; read `docker_kubernetes` per-context `error` instead of guessing. |

Verified live 2026-12-07 after the move: projects/containers from
`Docker` engine surface matched `docker compose ls -a` / `docker ps -a` exactly.
Unit tests for the pure modules, container service (fake engine), ordered
actions, and the MCP offline contract live in
`~/.config/opencode/mcp/docker-engine/test/` (`npm test`).
