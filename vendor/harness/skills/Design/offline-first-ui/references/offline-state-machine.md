# The offline state machine

The server owns the truth; the client mirrors it. One background loop probes the backend, publishes a result, and every component reads that result. A component that fetches on its own and keeps a private `isDown` boolean will disagree with the pill within one poll — that is the bug this document prevents.

All times are UTC ISO-8601 strings. Every duration is milliseconds.

## States

| State | Meaning | May show | Must show | Mutations |
| --- | --- | --- | --- | --- |
| `unknown` | no probe has finished yet (first paint, cold start) | skeletons only | "Checking the engine…" | disabled |
| `probing` | a probe is in flight; transient, never a resting state | previous snapshot **stamped** with its `lastSuccessAt`, else skeletons | the previous truth, unchanged | disabled |
| `online` | last probe reached the backend, `checkedAt` inside `2 × cadence` | live data | "last checked {checkedAt}" in the pill title/tooltip | enabled |
| `degraded` | last probe got through but the data is stale (`checkedAt` older than `2 × cadence`) or the snapshot carries error-level alerts | last snapshot, clearly stamped | "showing 12:04 data" + the alert that caused it | only what the alert leaves valid |
| `offline` | last probe failed at the transport level (connection refused, ENOENT, timeout) | the last snapshot **if** the product wants it, always stamped with `lastSuccessAt` | cause, last seen, one Retry | disabled |

Transitions:

```
unknown ──probe──▶ probing ──ok──▶ online
                      │              │
                      │              ├─ checkedAt age > 2×cadence ─▶ degraded
                      │              └─ transport fails ───────────▶ offline
                      └─fail─▶ offline ──after retryInMs──▶ probing
                      degraded ──probe ok──▶ online
```

Two rules that are not negotiable:

1. `probing` must never wipe the canvas. A dashboard that blanks every 30 seconds while retrying is worse than one that says "last seen 12:04".
2. `offline` must never present zeros as facts. `counts.containers === 0` means "zero containers"; the offline sentence is "we cannot see the engine, so we show nothing from it".

## Data visibility per state

"Never present cached data as live" is a rendering rule, not a storage rule. A snapshot may be kept and shown; what changes is the label and the timestamp beside it.

| Source | `online` | `degraded` | `offline` |
| --- | --- | --- | --- |
| Last snapshot numbers | current | stamped "12:04" | stamped "12:04" or omitted |
| Mutations (start/stop/delete) | enabled | per alert | disabled + reason |
| Retry button | hidden | secondary | **the** primary action |
| Detail that needs a live call (logs, inspect) | enabled | enabled if cached, else disabled | disabled |

Zeros from a *successful* probe are real zeros and render normally. Zeros from the offline fallback are placeholders and must not sit inside a KPI card that claims to be live: either hide the card grid or label the whole region "not live".

## Backoff schedule

Base 5000ms, doubling, capped at 30000ms. The delay is applied *after* a failure, so the first failure waits 5s and the schedule never polls faster than the online cadence.

| Consecutive failures (`attempts`) | Delay before the next probe | Cumulative |
| --- | --- | --- |
| 0 (online) | cadence, e.g. 5000ms | — |
| 1 | 5s | 0:05 |
| 2 | 10s | 0:15 |
| 3 | 20s | 0:35 |
| 4 | 30s | 1:05 |
| 5+ | 30s (cap) | +0:30 each |

Rules:

- **Reset on success.** `success()` sets `attempts = 0` and schedules the next probe at normal cadence, not at `0`. Otherwise the loop fires continuously after recovery.
- **Reset is immediate, not eventual.** The first successful probe republishes `ok: true` and clears `error`; do not wait for a second confirmation.
- **Forced refresh bypasses the window exactly once.** `force()` clears the timer for the next call only; if that probe fails, the schedule resumes at the *current* attempt count (a manual retry must not silently reset a 4-minute outage to 5s).
- **One probe in flight.** `shouldProbe()` is advisory; the caller also gates on its own in-flight promise. Two overlapping probes on a dead socket are how you get an unkillable timer.
- **The cap is a cap on probing, not on the UI.** The Retry button stays live the whole time; it is the escape hatch from the 30s window.

## Health payload (reference contract)

One endpoint, cheap, no expensive work on the request path. The background loop writes it; health reads it.

```json
{
  "ok": true,
  "pid": 12345,
  "uptime": 48213,
  "transport": { "kind": "pipe", "target": "\\\\.\\pipe\\docker_engine" },
  "engine": {
    "online": false,
    "checkedAt": "2026-01-01T12:04:31.000Z",
    "lastSuccessAt": "2026-01-01T12:02:10.000Z",
    "error": "connect ENOENT \\\\.\\pipe\\docker_engine",
    "retryInMs": 10000,
    "attempts": 2
  }
}
```

`ok` / `pid` / `uptime` describe **the console process**; `engine.*` describes **the backend**. They are different facts and must never be collapsed into one field — a process that is up while the engine is down is the normal offline case.

| Field | Type | Contract |
| --- | --- | --- |
| `online` | boolean | result of the last completed probe; `true` only if the transport reached the backend |
| `checkedAt` | ISO string \| null | when the last probe finished, success or failure; `null` before the first |
| `lastSuccessAt` | ISO string \| null | last probe that succeeded; never cleared by a failure; monotonic |
| `error` | string \| null | one line from the last failure; `null` exactly when `online` is `true` |
| `retryInMs` | integer ≥ 0 | ms until the next allowed probe; `0` while online |
| `attempts` | integer ≥ 0 | consecutive failures since the last success; drives the delay |

Invariants to assert in a unit test:

- `online === true` ⇒ `error === null && attempts === 0 && retryInMs === 0`.
- `online === false` ⇒ `attempts >= 1 && retryInMs > 0 && checkedAt !== null`.
- `lastSuccessAt` is never in the future and never regresses; `checkedAt` is non-decreasing.
- The payload stays under ~1KB: no snapshot, no container list, no stack trace.
- The endpoint returns `200` in both states. A health check that returns `503` when the engine is down turns every proxy and monitor into a liar about the console itself.

## Reference implementation

Pure, no timers, injected clock. Feed it a fake `now` in tests and a real one in the loop.

```js
/**
 * @param {{ baseMs?: number, maxMs?: number, cadenceMs?: number,
 *           now?: () => number }} options
 * @returns {{
 *   shouldProbe(t?: number): boolean,
 *   success(t?: number): void,
 *   failure(error: unknown, t?: number): number,
 *   force(): void,
 *   snapshot(t?: number): { attempts: number, retryInMs: number,
 *     nextProbeAt: string | null, lastSuccessAt: string | null, lastError: string | null },
 * }}
 */
export function createBackoff({
  baseMs = 5000,
  maxMs = 30000,
  cadenceMs = 5000,
  now = () => Date.now(),
} = {}) {
  let attempts = 0;
  let nextProbeAt = Number.NEGATIVE_INFINITY; // probe immediately at cold start
  let lastSuccessAt = null;
  let lastError = null;

  const delayFor = (n) => Math.min(maxMs, baseMs * 2 ** Math.max(0, n));
  const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);

  return {
    shouldProbe(t = now()) {
      return t >= nextProbeAt;
    },
    success(t = now()) {
      attempts = 0;
      lastError = null;
      lastSuccessAt = t;
      nextProbeAt = t + cadenceMs;
    },
    failure(error, t = now()) {
      attempts += 1;
      lastError =
        typeof error === 'string' ? error : error?.message ?? 'unknown backend error';
      nextProbeAt = t + delayFor(attempts - 1);
      return nextProbeAt;
    },
    force() {
      nextProbeAt = Number.NEGATIVE_INFINITY;
    },
    snapshot(t = now()) {
      return {
        attempts,
        retryInMs: attempts === 0 ? 0 : Math.max(0, Math.round(nextProbeAt - t)),
        nextProbeAt: attempts === 0 ? null : iso(nextProbeAt),
        lastSuccessAt: iso(lastSuccessAt),
        lastError,
      };
    },
  };
}
```

`force()` deliberately leaves `attempts` alone. If you want the button to also clear the attempt counter, do it explicitly at the call site and record why — a manual retry during a 40-minute outage should not make the UI claim it only failed once.

## Edge cases that produce lying UIs

| Case | Wrong | Right |
| --- | --- | --- |
| Clock jumps backwards | `retryInMs` negative | clamp to `0` (as above), probe now |
| Two tabs open | each polls | one server loop; tabs poll `/api/state` |
| Probe times out mid-write | half-updated `engine` object | build the whole payload, then assign once |
| Success arrives while a failure is rendering | order depends on arrival | compare `checkedAt`; ignore older results |
| Backend recovers between probes | pill still red for up to 30s | Retry bypasses; a successful probe flips immediately |
| Snapshot rebuild slower than the cadence | queue of builds | one build in flight, publish the last one, drop the queued generation |
| Tab hidden | background timer throttled | skip the poll on `visibilityState === 'hidden'`, probe on return |
