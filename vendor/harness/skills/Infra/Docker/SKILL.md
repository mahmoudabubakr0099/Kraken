---
name: Docker
description: Use this skill whenever a task touches Docker or Kubernetes on this machine — containers, images, Compose stacks, volumes, networks, Docker Desktop, WSL2/vmmemWSL memory or disk complaints, kind clusters, kubectl, pods, or manifests. Load it even when the user never says "Docker": phrases like "why is this running", "what is eating my RAM", "is there a duplicate", "clean this up", "stop the leftovers", "the stack won't start", or "the cluster shows 0" all belong here. It also covers the single Docker MCP (a local facade merging the Hub/docs gateway with the local engine control plane), which you should prefer over guessing.
license: Apache-2.0
compatibility: Docker Desktop 4.x with the docker CLI, WSL2 backend, kind and kubectl for clusters.
---

# Docker and Kubernetes on this machine

## The mental model that explains most complaints

There is exactly one Linux kernel on this box, and it runs inside a single lightweight VM whose Windows process is `vmmemWSL`. Everything Linux-side shares it: the Docker Desktop engine (the `docker-desktop` WSL distro), every container, every kind node, and any WSL distro you start. On a 16 GB machine the VM is capped at roughly half of RAM unless `.wslconfig` says otherwise.

Two consequences cause almost every question about this setup:

- **`vmmemWSL` is a high-water mark, not a live reading.** Linux page cache from image layers and volume reads is never returned to Windows on its own, so the VM grows to its busiest moment and then sits there looking like a leak. Containers can sum to 2.5 GB while `vmmemWSL` reports 6.5 GB — the difference is kernel memory plus reclaimable cache. Details and the fix in `references/wsl2-memory.md`.
- **Docker Desktop's Kubernetes page manages only its own built-in cluster.** A `kind` cluster is invisible there even though its nodes appear under Containers as `kindest/node` images. "0 clusters" is expected whenever you use kind. See `references/kubernetes-kind.md`.

## First move: map every container back to a repo

Never answer "what is this?" from the container name alone. The labels carry the truth, because Compose stamps every container with the project, the working directory, and the exact config files it was created from.

Prefer the `Docker` MCP (engine tools) — `docker_projects` (live label discovery, workingDir/configFiles/git per project) and `docker_containers` answer in one call what takes three CLI round-trips, with sampled cpu/mem included and page cache already excluded from memory. `docker_engine_health` tells you cached truth when the engine is down (complete offline shape, not a crash). Full tool map and the traps behind the numbers: `references/engine-api.md`.

CLI fallback (same labels, when the MCP is unavailable or you need raw fields):

```powershell
docker compose ls -a --format json
docker ps -a --format json
docker stats --no-stream --format json
```

Quote the Go template as a single argument or you will fight PowerShell. `--format json` is easier and stable; the pretty templates with nested quotes (`--format "{{.Label \"x\"}}"`) get mangled by PowerShell argument parsing and produce `docker ps accepts no arguments`.

From `docker ps -a --format json`, read:

| Label | Meaning |
|---|---|
| `com.docker.compose.project` | the stack name — **not** the folder name |
| `com.docker.compose.project.working_dir` | the repo the stack belongs to |
| `com.docker.compose.project.config_files` | every compose file merged in, in order |
| `com.docker.compose.service` | service name inside the compose file |
| `State` / `Status` | `exited (255)` usually means the engine restarted, not a crash |

Then group by `working_dir`. A container with no compose labels is either a stand-alone `docker run`, a `kind` node, or an MCP server container.

## Hunting duplicates — the four patterns that actually happen

1. **One project name, two repos.** Two different repos both declaring the same top-level `name:` (or folder basename) collide into a single Compose project. `docker compose ls` then lists both config files under one entry, and `docker compose down` in either repo can touch the other's network. Fix by setting a unique top-level `name:` or `COMPOSE_PROJECT_NAME` per repo.
2. **Two overlays of the same app.** A base `docker-compose.yml` plus a deployment overlay can produce two full copies of the same service (same image, different host port, two databases). They are duplicates only if nothing needs both — check ports and which one the frontend calls before stopping anything.
3. **Exited stacks with live volumes.** When a project moves to another runtime (for example Compose to kind), the old containers stay `exited` and keep their volumes plus multi-GB images. Those are pure disk, and the images are usually the biggest win.
4. **Same image, two tags.** Identical size and near-identical creation time on two tags is the signature of a rebuild, not two apps. Compare with `docker image inspect <ref> --format '{{.Id}} {{.Created}}'`.

Report before removing. A duplicate is a claim about intent, and intent lives in the user's head, not in the labels.

## Destructive operations

Cleaning up Docker is how people lose databases. Before any command that removes containers, images, volumes, networks, or build cache, state exactly what disappears and what cannot be recovered, then get an explicit yes. `docker compose down` keeps named volumes; `docker compose down -v` deletes them. `docker system prune` does not touch volumes by default but `--volumes` does. `docker image prune -a` deletes every image not used by a running container — including the 11 GB bench images you may still need.

Tier the risk in your head: dangling images and stopped containers are cheap; named volumes that hold Postgres data are not. Full policy and command reference in `references/cleanup.md`.

## Working with Compose

Use `compose.yaml`, pin image tags, give databases healthchecks, and gate dependents on `condition: service_healthy`. Validate the merged result with `docker compose config` before blaming the app for a config bug. Conventions and the overlay pattern are in `references/compose.md`.

## Working with Kubernetes

`kind` runs each "node" as a container, so a cluster is a Compose-free stack that still shows up in `docker ps`. Each node costs real memory even when idle: roughly 0.9 GB for a control plane and 0.5–0.6 GB per worker in this environment. That math decides whether a second cluster is a good idea.

Default to **one cluster with namespaces** rather than one cluster per project. Two clusters buy isolation you rarely need and cost a duplicate control plane, a second kubeconfig context, and ~1–1.5 GB of RAM. Reach for a second cluster only when you need a different Kubernetes version, a different CNI, or a hard blast-radius boundary. The decision table and cluster lifecycle commands are in `references/kubernetes-kind.md`.

kubectl on this machine comes from Docker Desktop (`{{HOME}}\AppData\Local\Programs\DockerDesktop\resources\bin\kubectl.exe`). `kind.exe` is not on PATH; the known working copy is `{{HOME}}\Repos\researches\opal@hrms\.tools\kind.exe`. If that path is gone, locate it with `Get-ChildItem -Path <repos> -Recurse -Filter kind.exe -ErrorAction SilentlyContinue | Select-Object -First 3 -ExpandProperty FullName` before concluding kind is unavailable. `helm` is not installed.

Manifest guidance (probes, resources, security context, validation) is in `references/manifests.md`.

## Use the Docker MCP before guessing

There is **one** Docker MCP, `Docker`. It is a local stdio facade
(`~/.config/opencode/mcp/docker/facade.mjs`) that merges two complementary
surfaces and routes each tool call to its owner:

- **Engine surface** (`mcp/docker-engine/`, local) — direct Engine API over pipe/unix/tcp (never CLI scraping), Compose-label project discovery, infra-ordered project start/stop/restart, validated container start/stop/restart/pause/unpause/rename/update, background `system df` disk accounting, and cached kind/kubectl readers. Starts without Docker Desktop and reports a complete offline snapshot when the engine is stopped. Mutations are real — confirm with the user first, and note it intentionally has **no delete/prune/volume tool at all**.
- **Gateway surface** (official Toolkit, `opencode` profile) — the Hub + docs + catalog tools: `fetch_docker_docs`, Hub repo/tag reads, namespace reads, `mcp-*` catalog management. It launches containers, so it needs Docker Desktop running; when Desktop is down those tools fail while the engine tools still answer.

Both surfaces keep their original tool names, so nothing above changes: engine
calls stay `docker_*`, gateway calls stay `fetch_docker_docs`, `checkRepository`,
`search`, and so on. The facade adds one failure mode: if a child is down, only
its tools fail; `docker_engine_health` still tells you the engine truth.

- `tools.Docker.fetch_docker_docs()` — takes **no query**; returns the docs index. Find the exact page in it, then `webfetch` that URL.
- Hub truth: `listRepositoryTags` → `getRepositoryTag` → `getRepositoryInfo`. Use these, not memory, before pinning a tag or digest.
- `checkRepository` / `checkRepositoryTag` **throw** on a missing repo/tag (404 as MCP error). Catch it and report "does not exist".
- `tools.Docker.search` is currently broken upstream (`invalid_enum_value "dhi"` when hardened images appear). Do not build a workflow on it; use the tag chain above.
- `getPersonalNamespace` and the namespace tools need the `dockerhub.pat_token` secret. Anonymous sessions cannot list private namespaces — say so instead of guessing one.
- `mcp-find` → `mcp-config-set` → `mcp-add` adds a catalog server **to the session**; `mcp-remove` when done. Prefer official publishers; any server runs third-party code with the config you give it.

Gateway tools, verified pass/fail behaviour, auth steps and fallback chain: `references/docker-mcp.md`. If Docker Desktop is stopped, gateway tools are unavailable until it starts — but the engine surface still answers (offline contract) and the CLI still works when the engine returns. Never start Docker Desktop just to use the MCP.

## Reporting style for this kind of question

Lead with the answer, not the investigation. "That 6.6 GB is the whole Docker VM, not a leak" beats a list of commands. Then give the evidence (numbers, labels, sizes), then the options with their costs. When several stacks are involved, a table beats prose: container, project, repo, RAM, port, verdict.

## References

- `references/compose.md` — Compose file structure, overlays, project naming, healthchecks.
- `references/cleanup.md` — safe cleanup ladder, what each command destroys, disk reclamation.
- `references/wsl2-memory.md` — why `vmmemWSL` holds memory, `.wslconfig`, reclaiming it.
- `references/kubernetes-kind.md` — kind internals, one-cluster vs many, lifecycle, contexts, ports.
- `references/manifests.md` — production-grade manifests, probes, resources, validation.
- `references/docker-mcp.md` — the facade and its gateway surface: real tool surface, verified behaviour, Hub auth, catalog servers, failure modes.
- `references/engine-api.md` — the engine surface of the `Docker` MCP: direct Engine API transport, label discovery, disk/stats accounting traps, ordered actions, mutation semantics, the never-delete list, failure modes.
- `references/troubleshooting.md` — port conflicts, unhealthy databases, pull errors, engine restarts.
