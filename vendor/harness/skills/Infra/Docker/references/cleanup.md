# Cleanup: what each command destroys

The goal is never "free space" — it is "free the space that costs nothing". Rank by risk before running anything.

## Tier 0 — free, reversible

```powershell
docker ps -a --filter status=exited --format json   # what is stopped
docker system df -v                                  # space by images/containers/volumes/build cache
docker image ls --filter dangling=true
```

Reading costs nothing. Always start here and report the numbers.

## Tier 1 — stopped containers and dangling images

```powershell
docker container prune          # removes ALL stopped containers
docker image prune              # removes untagged/dangling images only
docker builder prune            # build cache, rebuilds are slower afterwards
```

`docker image prune` without `-a` is genuinely safe: dangling images are intermediate layers nothing references. `docker container prune` removes stopped containers but **keeps their volumes**, which is why it looks safe and still sometimes isn't: an exited container can be the only record of which volume it used. Capture `docker ps -a --format json` first.

## Tier 2 — named images and old tags

```powershell
docker image ls --format "{{.Repository}}:{{.Tag}} {{.ID}} {{.Size}}"
docker image rm <ref>
```

This is where the real disk lives. Rebuilt bench/agent images at ~11 GB each plus their previous tags can outweigh everything else combined. Removing an old tag is usually safe because a newer tag of the same app exists; confirm with:

```powershell
docker image inspect app:new app:old --format '{{.Id}} {{.Created}}'
```

Same size and minutes apart = a rebuild, not two products.

## Tier 3 — volumes

```powershell
docker volume ls --filter dangling=true
docker volume inspect <name> --format '{{.Labels}} {{.Mountpoint}}'
```

Volumes are the only tier that can destroy **data** instead of artifacts. `docker volume prune` deletes every volume not attached to a container — including the volume of a stack you stopped five minutes ago to save RAM. Before pruning, list the names and map them to projects (`<project>_<volume>`). Postgres/MariaDB/Redis volumes are Tier 4 even though the command is the same.

## Tier 4 — whole stacks

```powershell
docker compose -p <project> down       # containers + network, volumes kept
docker compose -p <project> down -v    # volumes deleted — data gone
```

Also consider: is the project merely *moved* to another runtime? When a stack migrates to kind, the exited Compose containers, its images, and its volumes are all leftovers. Keep the volumes until the new deployment is verified, then remove.

## Reclaiming Windows disk after Docker cleanup

Deleting layers inside the VM does not shrink the VHDX unless `sparseVhd=true` is set in `.wslconfig`. Check:

```powershell
Get-ChildItem "$env:LOCALAPPDATA\Docker\wsl" -Recurse -Filter *.vhdx | Select-Object FullName,@{n='GB';e={[math]::Round($_.Length/1GB,1)}}
```

If the file is far larger than `docker system df` reports, the freed space is stranded inside the VHDX. `wsl --shutdown` plus a sparse/compact pass (or enabling `sparseVhd`) recovers it. Do not delete the VHDX file — that is every image and volume.

## The script to hand a user

Report in this shape, then stop and ask:

| Item | What it is | Frees | Loses | Risk |
|---|---|---|---|---|
| `bench:2026-12-03` image | previous build | 11.2 GB | rebuild time | none |
| exited `docker-*` stack | old Compose runtime of the same app | 0.3 GB | nothing (migrated to kind) | none |
| `*_postgres_data` volume | database files | 0.1 GB | the data | high |
| stopped containers | metadata | ~0 | the volume mapping record | low |

Never bundle a high-risk item into a "cleanup" without calling it out separately. The user says yes to "remove old images" far more readily than to "delete my database".
