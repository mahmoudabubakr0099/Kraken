# The Docker MCP: one facade, two surfaces

OpenCode runs one Docker MCP, `Docker`. It is a local stdio facade
(`~/.config/opencode/mcp/docker/facade.mjs`) that starts the official Toolkit
gateway and the local engine server as children, merges their tool lists, and
routes each `tools/call` to the owner. This file covers the gateway surface and
the facade contract; the engine surface has its own section at the bottom and
full detail in `engine-api.md`. In one line: gateway surface = Hub/docs/catalog,
engine surface = what is running on this machine.

The facade is launched as:

```jsonc
// ~/.config/opencode/opencode.jsonc
"Docker": {
  "type": "local",
  "command": ["node", "{{CONFIG_DIR}}\\mcp\\docker\\facade.mjs"],
  "timeout": { "startup": 120000, "catalog": 120000 }
}
```

The gateway child (`docker mcp gateway run --profile opencode`) is a thin supervisor.
The profile decides what is actually reachable; the facade does not change that.

```powershell
docker mcp profile list            # profiles
docker mcp profile show opencode   # servers + pinned images + tool schemas
docker mcp tools ls                # toolkit tools exposed by the gateway itself
docker mcp tools inspect <tool>    # exact input schema
docker mcp secret ls               # secret names only, never values
```

## What the `opencode` profile contains

| Server | Type | What it gives you |
|---|---|---|
| `docker-docs` | remote (`https://mcp-docs.docker.com/mcp`) | `fetch_docker_docs` — the docs discovery index |
| `dockerhub` | pinned image `mcp/dockerhub@sha256:76454af4…` | 13 Hub tools: search, repo/tag reads, namespace reads, two Hub writes |
| gateway built-ins | in-process | `mcp-find`, `mcp-add`, `mcp-remove`, `mcp-config-set`, `mcp-activate-profile`, `mcp-create-profile`, `mcp-exec`, `code-mode` |

There is **no Docker Engine server** in this profile. Containers, images, volumes,
logs and stats are CLI work (`docker …`) — or the engine tools of `Docker` (see the last
section) — unless you add a catalog server with `mcp-add`. The gateway MCP is a
Hub + docs + toolkit surface, not a control plane.

## Verified tool behaviour

Measured against the live gateway on 2026-12-06 (anonymous Hub, no PAT):

| Tool | Result | Notes |
|---|---|---|
| `fetch_docker_docs()` | works | takes **no query**; returns the docs index (links). Fetch the specific page next. |
| `listRepositoryTags` | works | `{count, next, previous, results[]}`; digests and per-arch images included. |
| `getRepositoryInfo` | works | description, pull count, `content_types` (may contain `unrecognized`). |
| `checkRepository` | **throws** on missing repo | 404 becomes an MCP error, not `{exists:false}`. Catch it. |
| `checkRepositoryTag` | works for present tags, **throws** 404 | present tag → sentence "…contains tag X"; missing → error. |
| `search` | **currently broken** | `Output validation error: invalid_enum_value "dhi"` when Docker Hardened Images appear in results. The tool's own output schema only allows `image/plugin/extension`. |
| `getPersonalNamespace` | fails anonymously | `InvalidTokenError` — needs `dockerhub.pat_token`. |
| `listNamespaces` / `listRepositoriesByNamespace` / `listAllNamespacesMemberOf` | fail anonymously | same token requirement; namespace arguments are explicit, there is no implicit personal default. |
| `mcp-find` | works | returns catalog entries with `config_schema`, `required_secrets`, `long_lived`. |
| `mcp-add` / `mcp-remove` | works | **session-scoped** registry changes; they do not rewrite the profile. |
| `mcp-config-set` | works | set config before `mcp-add` when `config_schema` is non-empty. |
| `mcp-exec` | works | call an already-loaded session tool by name. |
| `code-mode` | works | registers a JS tool whose body may call several MCP tools at once; use it to compose, never to bypass a mutation confirmation. |

### Tag verification without `search`

Use this chain; it is stable and does not depend on the broken tool:

1. `listRepositoryTags({namespace, repository, page_size})` — does the tag exist, what digest?
2. `getRepositoryTag({namespace, repository, tag})` — digest + media type + size.
3. `getRepositoryInfo({namespace, repository})` — is the repo real, when updated?
4. `fetch_docker_docs()` → find the exact `docs.docker.com/...` URL → `webfetch` it.

Treat a thrown 404 from step 1–3 as "does not exist" and say so; do not retry in a loop.

## Authentication (the missing piece)

Anonymous Hub calls work for public reads but are rate-limited and cannot see
personal/private namespaces. To make the namespace tools work:

```powershell
# PAT from https://hub.docker.com/settings/security — pipe it, never type it into chat
$pat = Read-Host -AsSecureString "Docker Hub PAT"
# convert and pipe, or write to a temp file and delete it
docker mcp secret set dockerhub.pat_token
docker mcp secret ls          # expect dockerhub.pat_token to appear
```

Then restart the gateway (restart OpenCode, or the Docker MCP server) and verify:

```text
tools.Docker.getPersonalNamespace()  -> { namespace: "<user>" }
```

Never commit a PAT, never echo it, and do not paste it into a conversation.
If the token is absent, say "Hub reads are anonymous; namespace/private tools are
unavailable" instead of guessing a namespace.

## Hub writes

`createRepository` and `updateRepositoryInfo` change the user's Docker Hub account.
They are not sandboxed and not reversible with a delete tool here. Treat them like
`docker push`: state exactly what will change, who owns it, and get an explicit yes.

## Adding servers from the catalog

```text
mcp-find("kubernetes kubectl")      -> entries with config_schema
mcp-config-set({server:"kubernetes", config:{config_path:"C:\\Users\\<u>\\.kube\\config"}})
mcp-add({name:"kubernetes"})        -> tools appear in this session
```

Rules:

- Prefer official/verified publishers; a catalog server runs third-party code in a container with whatever config you hand it.
- Anything with a `required_secrets` entry needs `docker mcp secret set` first.
- `mcp-add` is session-scoped; if a server should be permanent, add it to the profile with `docker mcp profile server`.
- Remove what you added when the task ends (`mcp-remove`) so the next session does not inherit surprise tools.

## Failure modes

| Symptom | Cause / fix |
|---|---|
| Facade `Docker` tools unavailable at session start | One or both children failed. Check stderr `[docker-facade]` lines: gateway needs Docker Desktop; the engine child is plain Node. Engine tools still answer when only the gateway is down. |
| `unknown tool "search"` via `docker mcp tools call` | the CLI call did not load the profile; call it from an OpenCode session, or pass the profile through the gateway. |
| `search` throws `invalid_enum_value "dhi"` | upstream schema bug; use the tag chain above. |
| `InvalidTokenError: missing part #2` | no `dockerhub.pat_token`; set it or stay anonymous. |
| Hub `toomanyrequests` | anonymous pull limit; authenticate instead of retrying. |

## The engine surface of `Docker` (local control plane)

Started inside the facade as a plain local stdio child
(`node ~/.config/opencode/mcp/docker-engine/server.mjs`, Node ≥20,
zero dependencies). It is the backend of the dismantled projects-manager
dashboard, kept deliberately:

| Tool | What it gives you |
|---|---|
| `docker_engine_health` | Cached engine truth: transport, online, lastSuccessAt, error, retry countdown/attempts |
| `docker_snapshot` | Full background-built snapshot (projects, standalone, kubernetes, disk, host, alerts); complete zeroed shape when offline |
| `docker_projects` | Lightweight live Compose project list from labels (state, workingDir, configFiles, git, ports/links, disk with shared images charged once) |
| `docker_containers` | All containers with health/ports/mounts/networks + sampled cpu/mem (page cache excluded); optional `project` / `kind_cluster` filters |
| `docker_disk_usage` | True `system df` accounting (LayersSize, Size−SharedSize reclaimable) from the background scan; returns `scanning:true` instead of blocking ~150 s |
| `docker_kubernetes` | kind clusters + active context via cached kubectl (context 60 s, cluster 15 s TTLs) |
| `docker_project_action` | Start/stop/restart a whole Compose project, infra-ordered, `t=10` on stop; volumes untouched |
| `docker_container_action` | start/stop/restart/pause/unpause one container (304 = success) |
| `docker_container_rename` | Validated rename (conflict/unchanged pre-checked; Compose labels unchanged) |
| `docker_container_update` | Allowlisted live resource/restart-policy update with client-side validation |

Differences from the gateway that matter in practice:

- **Startup:** the engine surface is a stdio Node child — it starts with no
  engine at all and answers with the offline contract. The gateway launches
  containers, so it is unavailable until Docker Desktop runs.
- **Mutations:** the four `*_action`/`rename`/`update` tools really change
  containers. Confirm with the user first (same rule as the CLI destructive
  operations). There is intentionally **no delete, prune, exec, or volume
  tool** — see the never-exposed list in `engine-api.md`.
- **Truth source:** Engine HTTP API over pipe/unix/tcp, never scraped CLI
  output — so it keeps working if Docker Desktop is swapped for a plain
  WSL engine (`DOCKER_HOST` only).

## Relationship to the CLI

The gateway answers "does this image/tag exist, what does the docs say, what
servers can I add". The engine surface of `Docker` answers "what is running on this machine,
what project/repo does it belong to, what does it cost, start/stop it". The
CLI remains the fallback for what neither offers (logs, exec, builds, raw
inspect) and the only path for destructive cleanup. Do not use Hub reads as a
substitute for `docker ps`, and do not use the CLI to guess at tags the Hub
can confirm.
