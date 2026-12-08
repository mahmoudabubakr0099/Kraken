# Provenance — a case study, not a stack requirement

These rules were not invented from a diagram. They are the residue of a specific milestone on a private local console, and each hard rule in [SKILL.md](../SKILL.md) exists because that console shipped the opposite behaviour first. Read this as *why*, not *how*: the stack below is one implementation, and nothing here requires Next.js, Docker, Windows or a named pipe.

## The case

`projects-manager` — a single-user control room for local Docker Compose projects, images, volumes and `kind` clusters. (Dismantled 2026-12-07: the UI was retired and its backend now lives as the `DockerEngine` MCP server — the snapshot/offline/backoff mechanisms below are preserved there. File paths in this case study are historical.)

| Aspect | Value |
| --- | --- |
| Framework | Next.js 16 App Router, React 19, TypeScript, Motion |
| Backend | local Docker Engine over a Windows named pipe; `kind` read through `kubectl` |
| Exposure | `127.0.0.1` only; one long-running `next start` on port 1010 |
| Snapshot | one background-refreshed object served by `/api/state`, plus `/api/health` |
| Constraint | the engine had to stay **stopped** for the whole milestone (the machine was needed for a game and a browser) |

That constraint is what made the work honest: there was no "start it and check" escape hatch, so every offline claim had to be provable from a stub, a fixture or a measurement.

## Five failures, five rules

### 1. A partial failure shape crashed every consumer

On a failed rebuild, the cache published only what it knew:

```js
// server/state.js (before)
const failure = {
  ok: false,
  error: error.message,
  generatedAt: new Date().toISOString(),
  transport: describeTransport(),
};
publish(failure);
```

The success path returns `engine`, `counts`, `usage`, `disk`, `projects`, `standalone`, `kubernetes`, `alerts`. The failure path returned none of them. `listContainers()` in `lib/engine.ts` falls back with `snapshot.projects.flatMap(...)` — a `TypeError` the moment the fallback ran, inside the very handler meant to be resilient. Pages that read `snapshot.counts.containers` crashed identically.

**Rule:** the failure response is the success shape with zeros and empty arrays, HTTP 200. See [state machine → data visibility](offline-state-machine.md#data-visibility-per-state) and the shape test in [verification → layer 2](verification-without-a-daemon.md#layer-2--route-handler-real-file-fake-boundary).

### 2. A 4-second rebuild loop with 6–12-second timeouts

`server/state.js` rebuilt the snapshot every `REFRESH_MS = 4000` with per-call timeouts of 6s–12s (plus 5s per container stats sample). With the engine absent, every poll nudged a rebuild, so the server spent most of its life sitting in connect timeouts, and the first request after any invalidation could block for the slowest one. The console burned CPU and RAM precisely when the machine needed it for something else.

**Rule:** back off while offline (`5s → 10s → 20s → 30s`), keep one probe/build in flight, skip host/disk/`kubectl`/child-process work entirely on the offline path, and gate the warm response time. See [state machine → backoff](offline-state-machine.md#backoff-schedule) and [verification → layer 4](verification-without-a-daemon.md#layer-4--warm-response-time-budget).

### 3. A green health pill with the engine down

`getHealth()` in `lib/engine.ts` returned:

```ts
{ ok: true, pid: process.pid, uptime: …, transport: describeTransport() }
```

and `/api/health` wrapped it in `200`. The top bar rendered `data.ok ? 'ok' : 'offline'` with a green dot and the label "engine pipe". The process was up; the engine was down; the UI said healthy. That is the single most expensive failure in the list, because it teaches the operator to distrust every other indicator.

**Rule:** `online` is a probe result, never a liveness flag; the payload carries `checkedAt`, `lastSuccessAt`, `error`, `retryInMs`, `attempts`; a green pill requires a probe inside `2 × cadence`. See [UI patterns → the pill](ui-status-patterns.md#the-pill).

### 4. Stale port copy on the one screen that explains the topology

The dev/staging server ran on 1011; the long-running service had moved to 1010. The settings screen still told the operator to open `127.0.0.1:1011`. Offline copy is read when someone is debugging, so a stale literal there sends them to a dead port and then to the wrong conclusion.

**Rule:** copy is part of the contract — assert the advertised host:port literal against the listening process ([verification gate 8](verification-without-a-daemon.md#gates)). See the per-route copy table in [UI patterns](ui-status-patterns.md#the-route-state).

### 5. A data table that scrolled sideways at 390

`app/globals.css` had:

```css
.table-wrap { overflow-x: auto; }
.data-table { min-width: 720px; }
```

At 1440 this is a harmless safety net. At 390 the page's `scrollWidth` exceeded `innerWidth`, the sticky top bar drifted out of alignment, and the last column (row actions) lived off-screen where touch users never found it.

**Rule:** no horizontal page scroll at 390; stack rows with `data-label` at ≤768; assert `document.documentElement.scrollWidth === window.innerWidth` and `wrap.scrollWidth === wrap.clientWidth`. See [verification → layer 5](verification-without-a-daemon.md#layer-5--dom-layout-and-console).

## Where the rules live now

| Rule | Motivated by | File |
| --- | --- | --- |
| Complete offline snapshot, 200 | partial failure shape | `server/state.js`, `app/api/state/route.ts` |
| Backoff + no slow work offline | 4s rebuild × 12s timeouts | `server/state.js` |
| Truthful `engine.online` | green pill, engine down | `lib/engine.ts`, `app/api/health/route.ts` |
| Pill / banner / route copy | one indicator doing all three jobs | `components/shell/TopBar.tsx`, `app/page.tsx` |
| Copy matches the process | 1011 leak into a 1010 service | `app/settings/page.tsx`, `package.json` scripts |
| No sideways table at 390 | 720px min-width | `app/globals.css`, `components/containers/ContainerTable.tsx` |

## What this skill deliberately does not carry

- No colour, type, spacing or motion values. The design authority is the `ui-ux-design` skill; this one references it by role.
- No Docker, Next.js or Windows API as a standard. `\\.\pipe\docker_engine`, `router.refresh()` and `data-label` are examples of a seam, not requirements.
- No claim that `online / checkedAt / lastSuccessAt / error / retryInMs / attempts` is an industry schema. It is a **reference contract** — small, complete, and cheap to assert. Rename fields if your codebase already has a vocabulary; keep the invariants.

## Licensing and originality

Every snippet here is original work written for this skill, derived from the milestone above. No third-party code was copied, and no framework's internal API is presented as a public one. The `createBackoff` implementation, the copy tables and the assertion sets are offered under the same terms as the rest of this skill collection.
