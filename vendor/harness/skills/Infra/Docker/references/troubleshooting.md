# Troubleshooting: fast triage

## Container will not start

```powershell
docker compose ps -a                 # exit code + health
docker compose logs --tail=80 <svc>
docker inspect <ctr> --format '{{.State.ExitCode}} {{.State.Error}} {{.State.OOMKilled}}'
```

| Symptom | Usual cause |
|---|---|
| `Exited (137)` | SIGKILL — OOM (check `OOMKilled`) or `docker stop` timeout |
| `Exited (143)` | SIGTERM — a clean stop, often the engine shutting down |
| `Exited (1)` immediately | bad command, missing env var, or migration failure |
| `Exited (255)` | the Docker engine restarted underneath it |
| `Up (unhealthy)` | healthcheck failing, not necessarily the app |
| restart loop with no logs | entrypoint cannot exec — wrong shebang, CRLF line endings, missing binary |

**CRLF** deserves a callout: a shell script with Windows line endings fails inside Linux with `exec format error` or `bad interpreter: /bin/sh^M`. Fix with `.gitattributes` (`*.sh text eol=lf`) rather than per-file conversion.

## Port already allocated

```
Bind for 0.0.0.0:5432 failed: port is already allocated
```

Find the owner instead of guessing:

```powershell
Get-NetTCPConnection -LocalPort 5432 -State Listen | Select-Object OwningProcess
Get-Process -Id <pid> | Select-Object Name,Path
```

Two stacks both publishing 5432 is the common case — the second silently fails while the first keeps serving. Give each stack a distinct host port and let the app talk to the service name on the container port.

## Database is "up" but the app cannot connect

`depends_on` without a health condition only waits for start. Postgres accepts TCP before it accepts queries. Confirm from inside the network:

```powershell
docker compose exec web sh -c "nc -z db 5432 && echo open"
docker compose exec db pg_isready -U postgres
```

If it works from the host but not from the container, the app is using `localhost` instead of the service name — inside a container, `localhost` is the container itself.

## Image pull errors

| Error | Cause |
|---|---|
| `pull access denied` / `unauthorized` | private repo, or `docker login` expired |
| `manifest unknown` | tag does not exist — verify with the Docker MCP tag chain before retrying |
| `toomanyrequests` | Hub rate limit — authenticate, or mirror |
| `no matching manifest for linux/amd64` | image is arm-only; check `docker manifest inspect <ref>` |

Verify tags through `tools.Docker` rather than assuming: the Hub is the authority on whether `foo:1.2.3` exists. Use `listRepositoryTags` → `getRepositoryTag` → `getRepositoryInfo`; `checkRepository`/`checkRepositoryTag` throw a 404 as an MCP error for a missing repo or tag, and `search` is currently broken upstream (`invalid_enum_value "dhi"`). Catch the 404 and report "does not exist" once; do not loop. Details: `docker-mcp.md`.

## Talking to the engine from a script

The `Docker` MCP (engine surface) does not need the CLI (see `engine-api.md` for the full pattern): the Engine API is reachable over the Windows named pipe `\\.\pipe\docker_engine` (or `DOCKER_HOST=tcp://…` / `unix://…`). Probe `/version` with a short timeout before anything else — it fails in milliseconds when the engine is down and tells you whether any other call is worth making.

Measured on this machine: `/system/df` (what `docker system df` wraps) took **~149 s** on Docker Desktop. Never call it on a request path. Either poll it in the background with a long TTL, or read `/images/json` plus `/containers/json` for a fast approximate view. The same rule applies to `kubectl`: cache context/cluster reads instead of spawning it every few seconds.

Do not start Docker Desktop on the user's behalf just to make a read succeed; report the engine as offline and let them decide.

## Disk full inside the VM

```
no space left on device
```

`docker system df -v` shows where it went. Deleting inside Linux does not shrink the Windows VHDX unless `sparseVhd=true`. If `/var/lib/docker` is small but the VHDX is huge, the space is stranded in the virtual disk — see `cleanup.md`.

## Docker Desktop engine not responding

```powershell
docker version            # "Cannot connect to the Docker daemon" = engine down
wsl -l -v                 # docker-desktop distro should be Running
```

Order of repair, cheapest first: restart Docker Desktop → `wsl --shutdown` then restart Desktop → check for a stuck `docker-desktop` distro → reset to factory defaults only as a last resort (it deletes images and volumes).

## Clock drift breaks TLS and tokens

WSL2 suspends with the host. After a long sleep, container clocks can be behind, causing certificate `not yet valid` errors and JWT `iat in the future`. `wsl --shutdown` and restart fixes it; a `sudo hwclock -s` inside the distro is the surgical option.

## Kubernetes-specific

| Symptom | Check |
|---|---|
| `ImagePullBackOff` | image not loaded into kind (`kind load docker-image`), wrong ref, or no registry creds |
| `CrashLoopBackOff` | `kubectl logs <pod> --previous`, then probes — a failing liveness probe looks like a crash |
| Pod `Pending` | `kubectl describe pod` events: insufficient CPU/memory, unbound PVC, node selector |
| Service has no endpoints | selector does not match pod labels |
| `connection refused` on NodePort | `extraPortMappings` missing, or workload listening on `127.0.0.1` instead of `0.0.0.0` |
| Cluster "0" in Docker Desktop | expected with kind — that page only manages Desktop's own cluster |

## Case study: `main` vs `yasta-admin-local` are not duplicates (2026-12-05)

Rescued from the dismantled projects-manager's `docs/YASTA.md` investigation.
The two Medusa stacks look like the duplicate pattern from `SKILL.md` but are
**intentional and not interchangeable**: `main` is the public storefront/backend
(repo `...\yasta@medusa`, ports 3030 storefront / 4040 backend / 5433 Postgres,
volume `main_postgres_data` = live catalogue/orders); `yasta-admin-local` is a
loopback-only offline admin/draft stack (`deploy/docker-compose.admin-local.yml`,
127.0.0.1:9010 backend / 5434 Postgres, its own restored DB, mail/payments
disabled). Keep both; never `down -v` either.

Why it *looks* wrong:

- Six of seven containers carry stale `working_dir`/`config_files` labels
  pointing at the pre-rename `...\comfortsign\main` (directory no longer
  exists). Compose stamps those labels at create time and they are immutable;
  only the post-move storefront has the new path. Cosmetic-plus-operational,
  not corruption — volumes attach by name, not path. Fix = pin volume names
  (`name: main_postgres_data` etc.) and project names (`-p main`), then
  recreate from `yasta@medusa`; never delete volumes.
- `docker compose up` from `yasta@medusa` without a pinned project name
  derives `yastamedusa` and can collide on 3030/4040/5433.
- First host request to `127.0.0.1:4040` after idle sometimes hangs/times out
  while in-container health and storefront→backend calls are fine. That is
  the Docker Desktop `wslrelay.exe` cold path (two listeners on 4040:
  `com.docker.backend.exe` + `wslrelay.exe`), not an app fault.
- `.env.admin-local` is absent (only `.example` exists), so the admin
  container runs with root `.env` values incl. mail keys (mail disabled).

## The general rule

Reproduce the smallest failing unit before changing anything. `docker compose run --rm <svc> sh` on the same image and network answers "is it the image or the wiring?" in one step, and `kubectl run tmp --rm -it --image=busybox --restart=Never -- sh` does the same inside a cluster. Changing config before isolating the layer usually adds a second bug to the first.
