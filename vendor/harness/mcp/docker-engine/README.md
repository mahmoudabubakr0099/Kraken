# DockerEngine MCP

Local MCP (stdio) server exposing the backend of the former
`projects-manager` dashboard (`{{HOME}}\Repos\researches\windows\projects-manager`),
dismantled on 2026-12-07. The dashboard's Next.js/static UI was disposable;
this backend was the valuable part, so it now lives here permanently and runs
as the engine child of the single `Docker` facade
(`~/.config/opencode/mcp/docker/facade.mjs`), which also carries the Docker MCP
Toolkit gateway surface (Hub/docs/catalog). It is not registered under its own
`DockerEngine` id any more.

Zero dependencies — Node ≥ 20 stdlib only (`node:http`, `node:fs`,
`node:child_process`). Protocol: MCP JSON-RPC 2.0, one message per line on
stdin/stdout (same shape as the local SearXNG MCP); lines are processed
strictly in order. Diagnostics never touch stdout.

## Tools

| Tool | Kind | Purpose |
|---|---|---|
| `docker_engine_health` | read | Cached engine reachability (online, transport, lastSuccessAt, error, retryInMs/attempts) |
| `docker_snapshot` | read | Full live snapshot: engine, counts, usage, disk, host, Compose projects, standalone containers, kind clusters, alerts |
| `docker_projects` | read | Lightweight project summaries discovered live from `com.docker.compose.project` labels |
| `docker_containers` | read | All containers with sampled cpu/mem; optional `project` / `kind_cluster` filters |
| `docker_disk_usage` | read | Background `system df` accounting (LayersSize, reclaimable rules); `scanning:true` until first scan lands |
| `docker_kubernetes` | read | kind/kubectl clusters (context cached 60 s, clusters 15 s) |
| `docker_project_action` | mutate | Start/stop/restart a whole Compose project, infra-first/apps-first ordering, volumes untouched |
| `docker_container_action` | mutate | start/stop/restart/pause/unpause one container (`timeout_seconds` 1–60) |
| `docker_container_rename` | mutate | Validated rename with unchanged/conflict pre-checks |
| `docker_container_update` | mutate | Allowlisted live resource/restart-policy update |

Mutations confirm-with-user first. There is intentionally no delete, prune,
exec, commit, archive, or volume tool — see the Docker skill reference
`references/engine-api.md` for the full never-exposed list and semantics
(304 = success, rename ≠ label rewrite, update zero = unchanged).

## Layout (provenance)

`lib/` modules are the projects-manager `server/` backend, copied and
import-flattened (plus one improvement: `actions.js` takes an injectable
`engine` for tests):

```
server.mjs          MCP stdio front-end (tools/list, tools/call)
lib/client.js       Engine HTTP API over pipe/unix/tcp (DOCKER_HOST resolution)
lib/normalize.js    Compose/kind label accessors, image reference normalization
lib/stats.js        One-shot stats sample -> cpu% / working-set memory
lib/state.js        Background snapshot: generation-guarded cache, offline backoff
lib/offline.js      Complete offline snapshot shape + bounded backoff + health builder
lib/disk.js         Background /system/df scan, 10 min TTL (LayersSize accounting)
lib/actions.js      Ordered project start/stop/restart (infra regex phases)
lib/containers.js   Container service: rename/start/stop/restart/pause/unpause/update + validation
lib/kubernetes.js   kubectl context/cluster readers with TTL caches
lib/host.js         Windows host disk (optional, degrades to null)
lib/repo.js         git branch/sha + package.json name for a working dir
lib/cache.js        TTL cache with in-flight de-duplication
lib/exec.js         Never-throwing child-process runner
test/               node:test suites (pure modules, fake-engine services, MCP offline contract)
```

## Verify

```powershell
cd ~/.config/opencode/mcp/docker-engine
npm test                  # 21 tests: units + fake-engine services + MCP protocol (dead endpoint)
node server.mjs           # stdio; drive with newline JSON-RPC (see test/mcp.test.js)
```

Live-verified after the move (2026-12-07): `docker_projects` matched
`docker compose ls -a` exactly (4 projects) and `docker_containers` matched
`docker ps -a` (15 containers), engine 29.10.1 over
`\\.\pipe\docker_engine`.

## Knobs

- `DOCKER_HOST` — engine transport override (tcp/unix/npipe); unset →
  Windows named pipe, Linux unix socket.
- No HTTP listener, no port, no config file. State is in-process caches
  only; restarting the server resets them (disk scan re-primes in the
  background on first snapshot).
