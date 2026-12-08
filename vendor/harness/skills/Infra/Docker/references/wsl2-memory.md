# WSL2 memory: why `vmmemWSL` never shrinks

## What the number means

`vmmemWSL` is the Windows process holding the WSL2 utility VM. Inside it live the Linux kernel, the Docker engine, every container, every kind node, and any running distro. Task Manager shows its **current working set**, which is a high-water mark in practice.

Memory inside that VM splits into three buckets:

| Bucket | Typical share | Returns to Windows? |
|---|---|---|
| Container processes (RSS) | 2–3 GB for a busy stack | Yes, when containers stop |
| Kernel slab + page tables + per-container overhead | 0.5–1 GB | Only on VM restart |
| **Page cache** (image layers, volume files, DB reads) | **the rest** | Only on pressure or explicit reclaim |

The page cache is why containers can sum to 2.5 GB while `vmmemWSL` reports 6.5 GB. Linux keeps file pages because re-reading `postgres` data files from disk is slow. Reclaiming them is safe but costs I/O, so the kernel waits for memory pressure rather than doing it eagerly.

This is not a leak. A leak would keep growing without bound; this plateaus.

## Defaults on a 16 GB host

| Setting | Default |
|---|---|
| `memory` | 50% of RAM (8 GB) — visible as the limit in `docker stats` |
| `swap` | 25% of RAM |
| `autoMemoryReclaim` | `disabled` |
| `sparseVhd` | off |

Check the effective limit from inside Docker:

```powershell
docker info --format '{{.MemTotal}}'
```

If that prints ~8.3e9 on a 16 GB machine, the cap is active and containers are being sized against 8 GB, not 16 GB. That matters: a Compose file asking for 6 GB of limits plus a 3-node kind cluster will OOM-kill Postgres long before Windows feels pressure.

## The config that fixes the "it never goes down" complaint

`%USERPROFILE%\.wslconfig`:

```ini
[wsl2]
memory=8GB
swap=2GB
autoMemoryReclaim=gradual
sparseVhd=true
```

- `autoMemoryReclaim=gradual` lets idle cached memory drain back after roughly five minutes without activity. `dropcache` is more aggressive; `disabled` is the default. Requires a recent WSL (2.0+); check with `wsl --version`.
- `sparseVhd=true` lets the VM's virtual disk shrink after you delete images. Without it, the VHDX only ever grows and `docker system prune` frees space inside Linux that Windows never sees reclaimed.
- Set `memory` **above** your real peak. A cap that is too low converts "Windows feels sluggish" into "the kernel kills the database", which is harder to diagnose and loses data.

Apply with `wsl --shutdown`, then restart Docker Desktop. That command stops every container and kind node; treat it as a restart, not a cleanup.

## Reclaiming memory right now, in order of cost

1. **Drop caches inside the VM** (keeps everything running, frees the cache portion):
   ```powershell
   wsl -d docker-desktop -u root -e sh -c "sync; echo 3 > /proc/sys/vm/drop_caches"
   ```
   Cheap and reversible; the cache refills as files are read again.
2. **Stop idle stacks** — `docker compose stop` in each repo. This frees real RSS, which is the memory that actually matters.
3. **`wsl --shutdown`** — full reset to ~1 GB. Everything stops, including kind.

## When it is actually a problem

Watch for these instead of the raw number:

- `docker stats` shows a container near 100% of the 8 GB limit → a real leak or an oversized JVM/Postgres config.
- Windows is paging constantly (disk at 100% in Task Manager) → the VM cap is too generous for 16 GB of host RAM.
- The VM grows past its configured cap → the config was written after the VM started; restart WSL.

## Reading the right metric

`docker stats` reports **container** memory. `vmmemWSL` reports **VM** memory. Neither is wrong; they answer different questions. When the user asks "why is this using 6.6 GB", the honest answer is "the VM is; the containers inside it use 2.6 GB and the rest is cache it will not give back by default". Then offer `.wslconfig` and `autoMemoryReclaim` as the durable fix.
