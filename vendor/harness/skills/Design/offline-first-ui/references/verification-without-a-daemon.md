# Verifying offline behaviour without a running backend

## The one rule

**Never start the daemon just to test.** Starting the engine to "see if offline works" changes the machine under test, hides the very failure you are shipping against, and is exactly what the operator will not have. Simulate the failure at a seam you own: a transport function, a child-process adapter, a clock. The daemon stays down for the whole session; the online branch is proven with a stub that returns a valid payload.

The corollary: every gate below must pass while the backend is *actually* unreachable, not with a fake that pretends to be unreachable on one code path.

## Gates

| # | Gate | Pass bar | Mechanism |
| --- | --- | --- | --- |
| 1 | Backoff schedule | `5, 10, 20, 30, 30` ms ×1000; success resets | pure unit, injected clock |
| 2 | Truthful health | `online:false`, `attempts ≥ 1`, `retryInMs > 0`, `lastSuccessAt` kept | unit, throwing transport |
| 3 | Offline shape | `200`, complete keys, empty arrays, numeric zeros, `host: null` | route handler test + HTTP check |
| 4 | No spawns | adapter call count `0` during an offline rebuild | spy + assert |
| 5 | Warm budget | max warm `/api/state` `< 1000ms` | 1 warmup + 4 samples |
| 6 | Layout | `scrollWidth === innerWidth` at 1440 and 390; table stacks ≤768 | DOM measurement |
| 7 | Mutations | every `[data-mutation]` is `disabled` or `aria-disabled="true"` | DOM |
| 8 | Copy | banner names the outage + last seen; exactly one retry per view | DOM text |
| 9 | Console | zero error-level entries on every route | CDP/WebDriver log |
| 10 | Focus | after Retry, focus is on the retry control and the ring is visible | keyboard activation |

## Layer 1 — pure units

The backoff is pure and clock-injected, so the schedule is a data assertion, not a sleep.

```js
// test/offline.test.js   →  node --test test/offline.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBackoff } from '../server/offline.js';

test('offline probes back off 5s → 10s → 20s → 30s and cap', () => {
  let t = 0;
  const backoff = createBackoff({ now: () => t });
  const delays = [];

  for (let i = 0; i < 5; i += 1) {
    assert.equal(backoff.shouldProbe(), true, `probe ${i + 1} must be allowed at t=${t}`);
    const next = backoff.failure('connect ENOENT', t);
    delays.push(next - t);
    t = next; // jump to the moment the next probe is allowed
  }

  assert.deepEqual(delays, [5000, 10000, 20000, 30000, 30000]);
  assert.equal(backoff.snapshot(t).attempts, 5);
});

test('no probe before the window, one probe at the boundary', () => {
  let t = 0;
  const backoff = createBackoff({ now: () => t });
  const next = backoff.failure('boom', 0);

  assert.equal(backoff.shouldProbe(next - 1), false, 'must not probe early');
  assert.equal(backoff.shouldProbe(next), true, 'must probe exactly at the boundary');
});

test('a success resets to cadence, clears the error, keeps the timestamp', () => {
  let t = 0;
  const backoff = createBackoff({ now: () => t });
  backoff.failure('boom', 0);
  backoff.failure('boom', 5000);

  t = 15000; // late success
  backoff.success(t);

  assert.deepEqual(backoff.snapshot(t), {
    attempts: 0,
    retryInMs: 0,
    nextProbeAt: null,
    lastSuccessAt: new Date(15000).toISOString(),
    lastError: null,
  });
  assert.equal(backoff.shouldProbe(19999), false, 'next probe is one cadence later, not now');
  assert.equal(backoff.shouldProbe(20000), true);
});
```

Health truthfulness — the assertion set matters more than the factory name:

```js
test('a failed probe is honest about the console and the engine', async () => {
  const status = createEngineStatus({
    transport: () => { throw new Error('connect ENOENT \\\\.\\pipe\\docker_engine'); },
  });
  status.markSuccess(Date.parse('2026-01-01T12:02:10.000Z'));

  const engine = await status.probe();

  assert.equal(engine.online, false);
  assert.equal(engine.error.includes('ENOENT'), true);
  assert.ok(engine.attempts >= 1);
  assert.ok(engine.retryInMs > 0);
  assert.equal(engine.lastSuccessAt, '2026-01-01T12:02:10.000Z', 'a failure must not erase the last success');
  assert.equal(status.processUp(), true, 'the console process is still up — do not conflate the two');
});
```

### Zero spawns

Put every `spawn`/`execFile` behind one adapter (the case study uses `server/util/exec.js`). Tests replace that specifier through a test-only loader and assert the call list is empty. Do not try to monkey-patch `node:child_process`; ESM namespaces are not writable and a half-patched module is a false pass.

```js
// test/helpers/exec-spy.mjs
export const spawned = [];
export const resetSpawns = () => { spawned.length = 0; };
export const spawnCalls = () => spawned;

export async function execFile(file, args = []) {
  spawned.push({ file, args });
  return { stdout: '', stderr: '' };
}
```

```js
test('an offline rebuild spawns no child process', async () => {
  resetSpawns();

  const snapshot = await getState();

  assert.equal(snapshot.ok, false, 'the fixture must actually be offline');
  assert.deepEqual(spawnCalls(), [], 'kubectl / powershell / docker must not run while the engine is down');
});
```

Wire it with `node --import ./test/helpers/state-register.mjs --test test/offline.test.js`, where the register hook maps `../server/util/exec.js` to the spy. If the build still calls `kubectl` through another path, this test fails — that is the point.

## Layer 2 — route handler, real file, fake boundary

Import the real `route.ts` and stub only the engine module's entry point. Assert `200` and the *complete* shape; a shape test that only checks `ok:false` lets a missing `projects` array through and the table crashes on first render.

```js
// test/state-route.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import * as route from '../app/api/state/route.ts';
import { setSnapshot } from './helpers/state-spy.mjs';

const REQUIRED = ['ok', 'generatedAt', 'engine', 'counts', 'usage', 'disk', 'host',
  'projects', 'standalone', 'kubernetes', 'alerts'];

test('offline /api/state is 200 with a complete, renderable shape', async () => {
  setSnapshot(offlineSnapshot({ error: 'connect ENOENT' }));

  const res = await route.GET(new Request('http://localhost/api/state'));

  assert.equal(res.status, 200, 'an absent engine is not a server error');
  assert.equal(res.headers.get('cache-control'), 'no-store');

  const body = await res.json();
  for (const key of REQUIRED) assert.ok(key in body, `missing top-level key: ${key}`);

  assert.equal(body.ok, false);
  assert.equal(body.engine.online, false);
  assert.equal(body.host, null);
  assert.ok(!Number.isNaN(Date.parse(body.generatedAt)), 'generatedAt must be ISO');

  for (const key of ['projects', 'standalone', 'kubernetes']) {
    assert.ok(Array.isArray(body[key]), `${key} must be an array`);
    assert.equal(body[key].length, 0, `${key} must be empty while offline`);
  }
  for (const [key, value] of Object.entries(body.counts)) {
    assert.equal(value, 0, `counts.${key} must be the numeric zero, not null`);
  }
  assert.ok(body.alerts.length >= 1, 'the shape must explain the outage somewhere');
});

test('a throwing engine still yields the offline shape, never a 500', async () => {
  setSnapshot(null); // engine boundary throws
  const res = await route.GET(new Request('http://localhost/api/state'));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).ok, false);
});
```

## Layer 3 — HTTP shape against the stopped backend

Run the app on a loopback port with the daemon down, then assert the wire, not the module.

```js
// verify/state-shape.mjs   →  node verify/state-shape.mjs
import assert from 'node:assert/strict';
const BASE = process.env.BASE ?? 'http://127.0.0.1:1010';

const res = await fetch(`${BASE}/api/state`, { cache: 'no-store' });
assert.equal(res.status, 200, `offline /api/state must be 200, got ${res.status}`);
assert.equal(res.headers.get('cache-control'), 'no-store');
assert.match(res.headers.get('content-type') ?? '', /application\/json/);

const body = await res.json();
for (const key of ['ok', 'generatedAt', 'engine', 'counts', 'usage', 'disk', 'host',
  'projects', 'standalone', 'kubernetes', 'alerts']) {
  assert.ok(key in body, `missing ${key}`);
}
assert.equal(body.ok, false);
assert.equal(body.engine.online, false);
assert.equal(body.host, null);
assert.deepEqual(body.projects, []);
assert.deepEqual(body.standalone, []);
assert.deepEqual(body.kubernetes, []);
assert.ok(!Number.isNaN(Date.parse(body.generatedAt)));
console.log('offline shape OK');
```

Headers, when you want to see them:

```powershell
curl.exe -sS -D headers.txt -o state.json --max-time 25 http://127.0.0.1:1010/api/state
findstr /I "HTTP/ cache-control: no-store content-type" headers.txt
```

Two curls one second apart must return the same `ok:false` and a *different* `generatedAt` only when a probe ran; a `force-dynamic`/`no-store` route must never serve a cached 200 with an old `checkedAt` and claim freshness.

Health on the wire:

```js
const health = await (await fetch(`${BASE}/api/health`, { cache: 'no-store' })).json();
assert.equal(health.engine.online, false);
assert.notEqual(health.engine.error, null);
assert.ok(health.engine.retryInMs > 0);
assert.ok(health.engine.attempts >= 1);
```

## Layer 4 — warm response-time budget

The offline path must be *cheap*. A warm hit that rebuilds a snapshot with three 12s timeouts fails the budget even though it eventually returns.

```js
const url = `${BASE}/api/state`;
await fetch(url, { cache: 'no-store' }).then((r) => r.arrayBuffer()); // warmup, not measured

const samples = [];
for (let i = 0; i < 4; i += 1) {
  const start = performance.now();
  const res = await fetch(url, { cache: 'no-store' });
  await res.arrayBuffer();
  samples.push(performance.now() - start);
}

const max = Math.max(...samples);
assert.ok(max < 1000, `warm /api/state max ${max.toFixed(0)}ms exceeds the 1000ms budget`);
console.log('samples ms:', samples.map((n) => n.toFixed(0)).join(', '));
```

Budget note: 1000ms is the operator-visible bar for a loopback console. On a slow CI box, assert `< 2000ms` there and keep `< 1000ms` as the local gate — but never raise it to hide a synchronous engine call.

## Layer 5 — DOM, layout and console

Transport is your choice (CDP, WebDriver, or the devtools console); the **expression** is the contract. Collect once per route at 1440×900 and 390×844.

```js
const evaluate = `(() => {
  const table = document.querySelector('.data-table');
  const wrap = document.querySelector('.table-wrap');
  const cells = table ? [...table.querySelectorAll('tbody td')] : [];
  const mutations = [...document.querySelectorAll('[data-mutation]')];
  return {
    viewport: window.innerWidth,
    pageWidth: document.documentElement.scrollWidth,
    bodyWidth: document.body.scrollWidth,
    tableOverflow: wrap ? wrap.scrollWidth - wrap.clientWidth : 0,
    tableMinWidth: table ? getComputedStyle(table).minWidth : null,
    unlabelledCells: cells.filter((td) => !td.dataset.label).length,
    retries: document.querySelectorAll('[data-retry]').length,
    banner: document.querySelector('[data-offline-banner]')?.textContent?.replace(/\\s+/g, ' ').trim() ?? null,
    mutationsDisabled: mutations.length > 0 && mutations.every((el) =>
      el.disabled || el.getAttribute('aria-disabled') === 'true'),
    horizontal: document.documentElement.scrollWidth > window.innerWidth,
  };
})()`;
```

Assertions:

```js
assert.equal(m.pageWidth, m.viewport, `page scrolls horizontally at ${m.viewport}px`);
assert.equal(m.horizontal, false);
assert.equal(m.tableOverflow, 0, 'the table wrapper must not scroll sideways');
assert.equal(m.retries, 1, 'exactly one primary retry per view');
assert.equal(m.mutationsDisabled, true, 'every mutation is disabled while offline');
assert.match(m.banner, /offline/i, 'the banner must name the outage');
assert.match(m.banner, /last (seen|checked)/i, 'the banner must carry a timestamp');

// 390 only
assert.equal(m.tableMinWidth, '0px', 'the table must stop enforcing 720px at 390');
assert.equal(m.unlabelledCells, 0, 'stacked cells need data-label');
```

Focus after retry — activate with the keyboard so `:focus-visible` matches:

```js
// click retry via Input.dispatchKeyEvent (Tab to the control, Enter to activate), then:
const focus = await evaluate(`(() => {
  const el = document.activeElement;
  if (!el || !el.hasAttribute('data-retry')) return { ok: false, tag: el?.tagName };
  const s = getComputedStyle(el);
  const ring = (s.boxShadow && s.boxShadow !== 'none') || (s.outlineStyle !== 'none' && s.outlineWidth !== '0px');
  return { ok: true, ring };
})()`);
assert.equal(focus.ok, true, 'focus must return to the retry control');
assert.equal(focus.ring, true, 'the focused retry must show a visible ring');
```

Console gate: enable `Runtime` and `Log`, navigate all routes, then assert every collected list is empty.

```js
assert.deepEqual(errors, [], 'zero console errors / exceptions across all routes');
// errors collected from: Runtime.exceptionThrown, Log.entryAdded (level "error"),
// Runtime.consoleAPICalled (type "error"). A favicon 404 counts — ship the icon.
```

Reduced motion: emulate the media feature and assert the banner is static.

```js
await send('Emulation.setEmulatedMedia', {
  features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
});
const motion = await evaluate(`(() => {
  const b = document.querySelector('[data-offline-banner]');
  if (!b) return { skipped: true };
  const s = getComputedStyle(b);
  return { duration: s.transitionDuration, transform: s.transform, opacity: s.opacity };
})()`);
assert.ok(['0s', '0.001s', '1ms'].includes(motion.duration) || motion.duration === '0s');
assert.equal(motion.transform, 'none');
assert.equal(motion.opacity, '1', 'reduced motion must not leave the banner transparent');
```

## Evidence to keep

One folder per gate with the raw output, not a screenshot of a green check: `backoff.json` (the delay array), `health.json`, `state-shape.log`, `spawns.log`, `timings.log`, `dom-1440.json`, `dom-390.json`, `console.json`, `copy.txt` (the banner string). A reviewer re-runs the commands from the log.

## Never

- `docker`, `docker compose`, `kind`, `kubectl` — not even `--version` — to "confirm" anything. The offline claim is about this process, not that tool.
- Start the daemon and pull the network cable; you cannot reproduce ENOENT that way reliably.
- Test recovery by starting the engine. Flip the stub to success and assert the pill/banner update in the same session.
- Leave a background probe loop running against the dead socket for an hour "to watch it". If you need drift, inject the clock.
- Assert only `ok:false`. The failure this skill exists to prevent is a partial shape that typechecks and crashes on `.map`.
- Accept a 503 from the app's own health route as "honest". The console is up; the engine is not. Two facts, two fields, status 200.
