# Compose: structure, naming, and the traps

## Canonical shape

```yaml
name: storefront          # explicit, unique per repo — never rely on the folder name
services:
  web:
    build:
      context: .
      target: runtime
    image: storefront:2026.12.04
    ports: ["3030:3030"]
    env_file: [.env]
    depends_on:
      db:
        condition: service_healthy
    healthcheck:
      test: ["CMD", "curl", "-fsS", "http://localhost:3030/health"]
      interval: 10s
      timeout: 3s
      retries: 5
      start_period: 20s
    restart: unless-stopped

  db:
    image: postgres:16-alpine
    environment:
      POSTGRES_PASSWORD: ${DB_PASSWORD:?set DB_PASSWORD}
    volumes:
      - db_data:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres"]
      interval: 5s
      timeout: 3s
      retries: 10

volumes:
  db_data:
```

## Rules that prevent 90% of the pain

- **Set `name:` explicitly.** Compose defaults the project name to the directory basename. Two repos named `main`, `app`, or `backend` then become one project, share one default network, and `docker compose down` in repo A detaches repo B's network. This has already happened here: two unrelated repos both resolved to project `main`.
- **Pin tags; avoid `latest`.** `latest` makes "it worked yesterday" untraceable. Prefer a version or date tag, and a digest in production.
- **Healthchecks must gate dependencies.** `depends_on` alone only waits for process start. Databases report ready long after the process forks. Use `condition: service_healthy` plus a native probe (`pg_isready`, `redis-cli ping`, `mysqladmin ping`).
- **Named volumes for data, bind mounts for source.** Bind-mounting a database directory on Windows Docker Desktop is an easy way to corrupt it and is dramatically slower than a named volume.
- **`container_name` only when something outside Compose needs it.** It blocks scaling and creates name collisions across stacks. Container names here already collide across projects because `container_name` is set (e.g. two `postgres` services).
- **Do not mount the Docker socket** unless the service genuinely orchestrates containers. It is root on the host.

## Overlays

Split concerns instead of one giant file:

```
docker-compose.yml            # base: services, volumes, networks
compose.override.yml          # auto-loaded dev tweaks (bind mounts, exposed ports)
deploy/docker-compose.ci.yml  # explicit -f in CI
```

`docker compose config` prints the **merged** result — use it whenever resolution order matters. From a repo with an overlay, the container labels record both files; that is how you tell which overlay created a given container.

## Project collisions, diagnosis, and repair

```powershell
docker compose ls -a --format json      # project -> config files, status
docker compose -p <project> ps          # what the project actually owns
```

Symptoms of a collision: one `docker compose ls` entry listing config files from two different directories; containers from repo A sharing a network with repo B; `down` in one repo unexpectedly breaking the other.

Repair without data loss:

1. Add a unique top-level `name:` to each repo's compose file.
2. Stop the old project: `docker compose -p <old> stop`.
3. Start each repo normally so containers are recreated under the new project names.
4. Named volumes are keyed by project name too, so renaming a project **orphans its volumes** (`<old>_data`). Either rename the volume under `volumes:` with an explicit `name:` to keep it, or copy the data first. Say this out loud before renaming a project that owns a database.

## Development ergonomics

- `docker compose watch` (Compose v2.22+) syncs code and rebuilds on change without full restarts.
- `docker compose up --build <svc>` rebuilds one service. Avoid `--build` on the whole stack for a one-line change.
- `docker compose logs -f --tail=100 <svc>` beats `docker logs` because it survives container recreation.
- `docker compose run --rm <svc> <cmd>` gives a one-off container on the same network and volumes — better than `docker exec` into a long-running one for migrations.

## Compose files are not the only source of containers

Containers without `com.docker.compose.project` labels come from `docker run`, from `kind` (nodes), or from the Docker MCP gateway (server containers labelled `docker-mcp=true`). Do not try to manage those with Compose commands.
