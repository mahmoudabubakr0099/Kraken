---
name: OfflineFirstUi
description: "Build or harden a local dashboard, admin console or control room whose backend — engine, daemon, sidecar, local service — may be stopped. Use when a UI needs offline/error/empty states, truthful health, bounded retry and backoff, degraded-mode copy, disabled mutations, or when you must prove all of that while the daemon stays down."
---

# Offline-first UI — a console that stays honest when the backend is gone

A local dashboard is a promise about a machine that may not be running. This is the discipline for that gap: detect the failure, say exactly what is known and when it was known, keep the operator's mental model intact, retry on a budget, and recover without a reload. It does not restyle anything — load the `ui-ux-design` skill for tokens, type, motion, focus and contrast, and reuse its components. This file is the behaviour contract those components sit on.

## When to use

"The engine is down", "the daemon isn't running", "the pill says healthy but the table is empty", "add an offline state", "retry/backoff", "degraded mode", "make the dashboard useful when nothing is up", "verify the UI without starting Docker/service X". Not for a public SaaS with an SLA — that has retries, queues and partial failure too, but the "the whole backend is absent" case is the one that breaks consoles.

## The loop

Six steps, in order. Each one has a gate in [verification](references/verification-without-a-daemon.md).

| # | Step | Output | Fails when |
| --- | --- | --- | --- |
| 1 | **Detect** | one probe with a timeout, owned by the server | browser fetches the thing directly; N tabs each probe |
| 2 | **Classify** | `unknown / probing / online / degraded / offline` | an ad-hoc boolean per component |
| 3 | **Render truthful status** | pill + banner + route copy, all from the same payload | green dot with no `checkedAt` |
| 4 | **Disable impossible actions** | `disabled` + reason, concept still visible | hiding the button so the row looks read-only |
| 5 | **Retry on a budget** | `5s → 10s → 20s → 30s` cap, one in-flight probe | fixed 4s loop with 12s timeouts |
| 6 | **Recover** | backoff reset on first success, data republished | stale snapshot left stamped "live" |

The state machine, data-visibility rules and the payload contract: [offline-state-machine](references/offline-state-machine.md).

## Health contract (reference contract)

Expose one small JSON object. Names below are the contract used by this skill; adapt them, don't replace the fields with a prose string.

```json
{
  "online": false,
  "checkedAt": "2026-01-01T12:04:31.000Z",
  "lastSuccessAt": "2026-01-01T12:02:10.000Z",
  "error": "connect ENOENT \\\\.\\pipe\\docker_engine",
  "retryInMs": 10000,
  "attempts": 2
}
```

- `online` is the probe result, never a server-liveness flag. A process answering HTTP is not an online engine.
- `lastSuccessAt` survives failures; it drives every "last seen" label.
- `retryInMs` is the countdown to the next allowed probe, `0` while online.
- `error` is one operator-safe line: no stack, no token, no absolute path.
- Health stays cheap: it returns what the background probe already knows and never blocks on the engine.

## Backoff

Doubling from a base, capped: attempt 1 waits 5s, 2 → 10s, 3 → 20s, 4+ → 30s. Reset to the base on the first success. A user-initiated **Retry** may bypass the window exactly once; it must not start the daemon, and it must not create a second timer. Full schedule and a pure `createBackoff` implementation: [state machine](references/offline-state-machine.md#backoff-schedule).

## Three status surfaces

| Surface | Use for | Never for |
| --- | --- | --- |
| Top-bar pill | the always-visible, one-bit truth on every route | the only explanation of the outage |
| Global banner | an engine-wide outage under the top bar, one per app shell | a per-row or per-field problem |
| Route empty state | the page's own canvas is empty *because* of the outage | duplicating the banner's text verbatim |

Copy, markup and accessibility for each: [ui-status-patterns](references/ui-status-patterns.md).

## Hard rules

1. **No green without a probe.** An `ok`/healthy pill requires `online: true` whose `checkedAt` is inside `2 × cadence`; older is "last checked 12:04", not healthy.
2. **Failure returns the success shape.** The offline response is the complete snapshot with zeros and empty arrays, HTTP 200 — not a partial error object, not a 500. Nested consumers must not need a guard for every key.
3. **Cached data is never labelled live.** Anything served from the last good snapshot carries `lastSuccessAt` in the chrome and a "last seen" line on the data itself.
4. **One timer, one in-flight probe.** A probe that is already running is not started again; nothing probes before `nextProbeAt`.
5. **Offline does no slow work.** Skip disk scans, stats sampling, `kubectl`, PowerShell and any child process while the probe fails. The request path never awaits a multi-second call.
6. **Disable, don't hide.** A mutation that cannot land stays in place with `disabled`, `aria-disabled` and a visible reason. Removing it teaches the operator a false layout.
7. **Exactly one primary Retry per view.** It refetches, re-renders in place, restores focus to itself, and says "Checking…" while busy.
8. **Offline ≠ empty ≠ error.** Three states, three copies, three actions. "No containers" over a dead engine is a lie.
9. **Announce transitions, not polls.** `role="status"` + `aria-live="polite"` for status changes; `role="alert"` only when a state degrades or a mutation fails.
10. **No horizontal scroll at 390.** Assert `document.documentElement.scrollWidth === window.innerWidth`; stack data tables with labelled rows at ≤768 instead of shrinking type.

## Do / don't

| Do | Don't |
| --- | --- |
| "Engine offline · last seen 12:04" | "Disconnected" with no time or cause |
| One banner + one Retry per view | A retry button in the banner and another in every card |
| Show the last snapshot, stamped | Keep stale numbers looking live |
| `disabled` button + inline reason | Hide start/stop so the row looks read-only |
| Zeros, empty arrays, `alerts: [...]` | `{ ok: false, error: "..." }` and let the table crash |
| Probe every 5/10/20/30s, cap | Retry every render, or every 4s forever |
| Route copy that names the missing thing | "Something went wrong." |
| Keyboard-visible focus after Retry | Focus lost to `<body>` |

## Verification gates

| Gate | Assertion |
| --- | --- |
| Offline shape | `GET /api/state` → 200, every top-level key present, arrays `[]`, counts numeric `0`, no 500 |
| Truthful health | transport throws → `online:false`, `attempts ≥ 1`, `retryInMs > 0`, `lastSuccessAt` preserved |
| Backoff | probe times `5s, 10s, 20s, 30s, 30s`; success resets to base; forced refresh bypasses once |
| Zero spawns | child-process adapter call count `0` across an offline rebuild |
| Warm budget | warm `/api/state` max `< 1000ms` over 4 sequential requests |
| Layout | `scrollWidth === innerWidth` at 1440 and 390; table stacks at ≤768 |
| Console | `0` error-level entries across every route |
| Copy | the advertised host:port literal matches the listening process |

Snippets, the exact assertions and the no-daemon rule: [verification](references/verification-without-a-daemon.md).

## References

[offline-state-machine](references/offline-state-machine.md) · [ui-status-patterns](references/ui-status-patterns.md) · [verification-without-a-daemon](references/verification-without-a-daemon.md) · [provenance](references/provenance.md)

Where these rules came from, and the five failures that produced them: [provenance](references/provenance.md).
