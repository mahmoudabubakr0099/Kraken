# UI status patterns

The state machine is invisible until it reaches the DOM. These are the three surfaces it reaches, what each is allowed to say, and the copy that keeps an operator oriented. Colours, type and spacing come from the `ui-ux-design` skill — reference the status tokens there, never a raw hex here.

## Pick the surface

| Question | Surface | Because |
| --- | --- | --- |
| "Is the backend reachable right now?" asked on every route | **top-bar pill** | persistent, one bit, zero layout cost |
| "The outage affects the whole console; say it once." | **global banner** | one message, one Retry, under the shell header |
| "This page's canvas is empty *because* of the outage." | **route empty state** in the page body | the page owns its own explanation and its own retry point |
| "One card/row cannot load, siblings can." | **inline notice** on that card | keeps the failure next to the data it blocks |
| "The user just did something that failed." | **toast** (`role="alert"`, persists) | result of an action, not a property of the world |

Rules of combination:

- Pill **always**; banner **only** for a console-wide outage; route state **only** when the route would otherwise show a false zero.
- Never stack the banner and a full-page offline state in the same viewport at the same size. If both exist, the route state is compact (one panel inside the normal layout), not a second hero.
- A pill is never the only explanation. It is a signal; the banner or route copy is the sentence.

## The pill

One element, `<span class="status-pill" role="status" aria-live="polite">` with a dot and a word. The dot is decorative (`aria-hidden`); the word carries the state, so colour is never the only signal.

| State | Text | `data-state` |
| --- | --- | --- |
| unknown | "engine …" | `warn` |
| online | "engine online · 12:04" | `ok` |
| degraded | "engine stale · 12:04" | `warn` |
| offline | "engine offline · last seen 12:04" | `bad` |

**No green without a probe.** The pill may render `ok` only when `engine.online === true` *and* `checkedAt` is within `2 × cadence` of the client clock. If `checkedAt` is older, degrade the label even if the last response said `online: true` — a cached 200 is not a live engine. The date/time in the label is the probe time, not `Date.now()`.

Keep the label under ~34 characters so the top bar never wraps; put the full sentence in `title`.

## The banner

Placed once in the app shell, under the top bar, above the route content. Rendered by the shell, not by pages, so it cannot be forgotten on a new route.

```html
<section class="engine-banner" data-offline-banner role="status" aria-live="polite">
  <span class="engine-banner-dot" aria-hidden="true"></span>
  <p>
    <strong>The local engine isn't responding.</strong>
    Showing the last snapshot from <time datetime="2026-01-01T12:04:00Z">12:04</time>.
    Start Docker Desktop, then retry.
  </p>
  <button type="button" class="btn" data-retry>Retry connection</button>
</section>
```

- `role="status"` is polite: it announces when the banner appears, without stealing focus. Do not use `role="alert"` here; the outage is continuous, not an event.
- Changing the banner's text in place (same node) is what triggers the announcement. Mounting a fresh node with text already inside may not announce — update a text node, or set the message in a `useEffect` after mount.
- The banner appears for `offline` and `degraded`; it disappears on `online`. It must not disappear while `probing` after a manual retry — keep it with "Checking…" so the operator sees their click had an effect.
- One expression of the outage per shell. If the banner exists, route states do not repeat "the engine is offline" at banner size.

## The route state

Each route explains the outage in its own vocabulary, because the operator is looking at that route for a reason.

| Route | Title | Hint | Retry |
| --- | --- | --- | --- |
| Dashboard | "No live numbers" | "The engine is offline, so metrics and projects are paused. Last snapshot 12:04." | yes |
| Containers | "Can't list containers" | "The engine didn't answer. The list will fill in when it's back." | yes |
| Kubes | "No cluster data" | "Kind needs the engine, and the engine is offline. Nothing was changed." | yes |
| Settings | "Engine details unavailable" | "This console serves 127.0.0.1:1010 and talks to the engine on `\\.\pipe\docker_engine`. Last check 12:04." | yes |

The settings line matters: an offline screen is where operators go to check *what* they are talking to. A stale port or a wrong socket path there is worse than no copy.

## One primary Retry

Exactly one primary retry action per view. Secondary copies (a ghost "Refresh" in a card header) are allowed only if they call the same function.

```tsx
const buttonRef = useRef<HTMLButtonElement>(null);
const [busy, setBusy] = useState(false);

async function retry() {
  if (busy) return;
  setBusy(true);
  try {
    await fetch('/api/refresh', { method: 'POST' }); // forces one probe
    router.refresh();                                // re-render in place
  } finally {
    setBusy(false);
    buttonRef.current?.focus({ preventScroll: true });
  }
}

<button
  ref={buttonRef}
  type="button"
  className="btn"
  data-retry
  aria-busy={busy}
  disabled={busy}
  onClick={retry}
>
  {busy ? 'Checking…' : 'Retry connection'}
</button>
```

Contract:

- It forces exactly one probe. It does not start the daemon, and it does not spin a second timer.
- It re-renders the current route without a full reload (`router.refresh()` in App Router; `refetch()` in a query cache).
- It keeps focus on itself after the click. A retry that drops focus to `<body>` strands keyboard users.
- While busy it is `disabled` + `aria-busy="true"` and the label changes; a colour change alone is not proof.
- If it fails, the banner stays and the label returns to "Retry connection" — never a silent revert.

## "Last seen" copy

- Always a real timestamp from `checkedAt` or `lastSuccessAt`, formatted with `toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })`.
- Wrap in `<time datetime="…">` so the machine-readable value survives.
- Say **last seen** for data and **last checked** for the probe. They are different: the snapshot can be older than the check.
- No relative ticking ("4 minutes ago") that re-renders every second; recompute only when the payload changes. If you want relative copy, compute it once per render and keep the absolute time in `title`.
- Never invent a time. If `checkedAt` is `null`, say "not checked yet", not "just now".

## Disabling mutations

Disable, never hide. A hidden start button makes a stopped container look unmanageable; a disabled one teaches the topology.

```tsx
<button
  type="button"
  className="btn"
  data-mutation="start"
  disabled={!online}
  aria-disabled={!online}
  aria-describedby={!online ? 'offline-reason' : undefined}
>
  Start
</button>
```

- `disabled` removes it from the tab order; if the operator must be able to read *why*, prefer `aria-disabled="true"` + a no-op handler + the reason text, so it stays focusable.
- Put the reason where it is read: an inline `<span id="offline-reason">Engine offline</span>` or `title`, not only a tooltip.
- Keep the concept's affordance visible (button outline, menu item), drop the action.
- Never optimistic, never queue an action to fire later. A queued stop that lands 20 minutes later is a data-loss bug with a friendly label.
- A failed mutation is an alert, not a state: toast `role="alert"`, keep the dialog open, keep the button enabled to retry.

## Empty vs error vs offline

| Situation | Detection | Title | Action |
| --- | --- | --- | --- |
| **Empty** | probe succeeded, array length `0` | "No containers yet" | "Start a project" / docs link |
| **Error** | probe succeeded, this resource failed (404, 500 on one call) | "Couldn't load pod logs" | Retry that call |
| **Offline** | probe failed at transport | "Can't reach the engine" | Retry connection |
| **Degraded** | probe succeeded, data stale or alert present | "Showing 12:04 data" | Refresh |

An empty state over an offline engine is a lie and the most common one. Gate every "nothing here" on `online === true`; otherwise render the offline state, even if the array is also empty.

## Accessibility

| Requirement | Implementation | Check |
| --- | --- | --- |
| Status announced | `role="status"` + `aria-live="polite"` on pill/banner | text node changes, not remounts |
| Failure announced | `role="alert"` on failed-mutation toast | appears in the live region |
| Not announced on poll | update only when the *state* changes, not on every fetch | no repeated announcements |
| Focus after retry | `focus({ preventScroll: true })` on the retry control | `document.activeElement` is the button |
| Focus visible | `:focus-visible` ring on every new control (token from `ui-ux-design`) | keyboard-only pass, screenshot |
| Disabled reason | `aria-describedby` to a visible sentence | screen reader reads it |
| Busy | `aria-busy="true"` + label swap | audit the button while pending |
| Reduced motion | no sliding banner; opacity only, ≤1ms under `prefers-reduced-motion` | emulate the media feature |
| Contrast | offline text uses `--text-secondary`, not `--text-muted` on cards | measure the pair |

A banner that mounts already containing its text may never announce; a banner whose text is replaced after mount will. Prefer the second.

## Copy

| Slot | Good | Bad |
| --- | --- | --- |
| Pill, online | "engine online · 12:04" | "Healthy" (no probe, no time) |
| Pill, offline | "engine offline · last seen 12:04" | "Disconnected" |
| Banner title | "The local engine isn't responding." | "Something went wrong." |
| Banner hint | "Showing the last snapshot from 12:04." | "Data may be outdated." |
| Retry | "Retry connection" | "Try again" / "Reload" |
| Retry busy | "Checking…" | a spinner with no label |
| Dashboard offline | "No live numbers" | "No projects found" |
| Containers offline | "Can't list containers" | "0 containers" |
| Mutation disabled | "Engine offline — start is unavailable" | greyed button, no reason |
| Failed mutation | "Couldn't stop web-api. The engine went offline during the request." | "Error" |
| Settings | "talks to the engine on `\\.\pipe\docker_engine`" | a port from the previous milestone |
| Recovery | banner disappears, pill flips to "online · 12:05" | toast "Reconnected!" for 10s |

Voice: present tense, second person, no exclamation, no "oops", no blame. Name the component that is down (`engine`, `daemon`, `service`) rather than "the server" when the distinction matters — the console process is up, the engine is not.

## Anti-patterns

- Green dot driven by `fetch('/api/health').ok` on a process that never probes the engine.
- A retry button that reloads the page and replays the entrance animation.
- Disabling the whole page (a scrim) instead of the impossible controls — the operator can no longer read what they have.
- "Offline" copy that also hides the navigation, so the operator cannot reach Settings to see the transport.
- A per-card retry next to a banner retry next to a pill that is also clickable.
- Toasting "Reconnected" after a manual retry that actually failed.
- Rendering `0` in a KPI card while the engine is offline.
