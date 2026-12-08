# Component recipes

Assumes the tokens from [palette](palette.md) on `:root`: tints at 12% fill, 35–45% borders. Every control covers default → hover → active → focus-visible → disabled, plus busy/loading where it acts.

## Buttons

One filled pill per view. Secondary is outlined, ghost is text-only, danger is a red outline everywhere except the confirm dialog, where it fills.

```css
.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 8px;
  height: 32px; padding: 0 12px; border: 1px solid var(--border-subtle);
  border-radius: var(--radius-pill); background: transparent; color: var(--text-secondary);
  font: 500 12px/1 var(--font-ui); white-space: nowrap; cursor: pointer;
  transition: background 120ms ease, border-color 120ms ease, color 120ms ease, transform 90ms ease;
}
.btn:hover { background: var(--row-hover); border-color: var(--border-strong); color: var(--text-primary); }
.btn:active { transform: translateY(1px); }
.btn:focus-visible { outline: none; box-shadow: var(--focus-ring); }
.btn:disabled, .btn[aria-busy="true"] { opacity: 0.45; cursor: not-allowed; pointer-events: none; }

.btn-primary {
  height: 34px; padding: 0 16px; border: 0;
  background: var(--text-primary); color: var(--bg-base); font: 600 13px/1 var(--font-ui);
}
.btn-primary:hover { background: var(--text-primary); color: var(--bg-base); opacity: 0.9; }
.btn-danger { border-color: rgba(255, 61, 94, 0.35); color: var(--accent-red); }
.btn-danger:hover { background: rgba(255, 61, 94, 0.1); border-color: rgba(255, 61, 94, 0.55); color: var(--accent-red); }
.btn-icon { width: 32px; padding: 0; border-color: transparent; }
```

Do: shorten the primary label rather than wrapping it; icon before text. Don't: make "Refresh" or "Cancel" primary; don't signal busy with colour alone — set `aria-busy` and swap the label to "Stopping…".

## KPI card

```css
.stat {
  position: relative; overflow: hidden; padding: 16px;
  border: 1px solid var(--border-subtle); border-radius: var(--radius-xl); background: var(--bg-card);
}
.stat::before {
  content: ""; position: absolute; inset: 0 0 auto 0; height: 1px;
  background: linear-gradient(90deg, transparent, rgba(77, 141, 255, 0.45), transparent);
}
.stat-label { display: block; font: 600 11px/1.25 var(--font-ui); letter-spacing: 0.06em;
  text-transform: uppercase; color: var(--text-muted); }
.stat-value { display: block; margin-top: 6px; font: 300 40px/1.05 var(--font-ui);
  letter-spacing: -0.01em; font-variant-numeric: tabular-nums; color: var(--text-primary); }
.stat-value small { font-size: 15px; font-weight: 400; color: var(--text-muted); }
.stat-sub { display: block; margin-top: 2px; font-size: 12px; color: var(--text-muted); }
```

One numeral, a unit in `<small>`, one sub-line of context. No sparkline behind the numeral; no count-up animation on each poll.

## Dense table

```css
.table-wrap { border: 1px solid var(--border-subtle); border-radius: var(--radius-lg);
  background: var(--bg-panel); overflow: auto; }
.table { width: 100%; border-collapse: separate; border-spacing: 0; font-size: 13px; }
.table th {
  position: sticky; top: 0; z-index: 1; height: 32px; padding: 0 12px;
  background: var(--bg-panel); border-bottom: 1px solid var(--border-subtle);
  font: 600 11px/1.25 var(--font-ui); letter-spacing: 0.06em; text-transform: uppercase;
  color: var(--text-muted); text-align: left; white-space: nowrap;
}
.table td { height: 40px; padding: 0 12px; border-bottom: 1px solid var(--border-subtle);
  color: var(--text-secondary); }
.table tbody tr:hover { background: var(--row-hover); }
.table tbody tr:focus-within { background: var(--row-hover-strong); }
.row-actions { display: flex; justify-content: flex-end; gap: 4px;
  opacity: 0; transition: opacity 120ms ease; }
tr:hover .row-actions, tr:focus-within .row-actions { opacity: 1; }
@media (hover: none) { .row-actions { opacity: 1; } }
```

Status first (dot + word), identity second (mono truncation), metrics right-aligned and tabular. Keep the trailing action cell at a fixed width so rows never reflow. Hover plus hairlines is enough; never hide actions from keyboard users.

## Confirm dialog

420px, focus trap, Esc closes, initial focus on Cancel, focus returns to the trigger.

```css
.scrim { position: fixed; inset: 0; z-index: 90; display: grid; place-items: center; padding: 24px;
  background: rgba(3, 6, 12, 0.6); backdrop-filter: blur(3px); }
.dialog { width: 420px; max-width: 100%; padding: 20px; border: 1px solid var(--border-strong);
  border-radius: var(--radius-xl); background: var(--bg-card); box-shadow: var(--overlay-shadow); }
.dialog h2 { margin: 0; font: 600 15px/1.4 var(--font-ui); color: var(--text-primary); }
.dialog p { margin: 6px 0 0; font-size: 13px; line-height: 1.5; color: var(--text-secondary); }
.dialog-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 20px; }
.dialog .btn-danger[data-confirm] { background: var(--accent-red); border-color: transparent; color: var(--on-accent); }
```

Name the object and the consequence ("Restart **postgres**? Two dependents reconnect."). Two actions maximum; destructive dialogs do not close on scrim click.

## Toasts

```css
.toast-stack { position: fixed; right: 24px; bottom: 24px; z-index: 100;
  display: grid; gap: 8px; width: min(360px, calc(100vw - 32px)); }
.toast { display: flex; gap: 10px; align-items: flex-start; padding: 12px 14px;
  border: 1px solid var(--glass-border); border-radius: var(--radius-lg);
  background: rgba(10, 13, 21, 0.88); backdrop-filter: var(--glass-blur);
  box-shadow: var(--overlay-shadow); font-size: 13px; color: var(--text-secondary); }
.toast[data-tone="success"] { border-color: rgba(46, 212, 127, 0.35); }
.toast[data-tone="error"] { border-color: rgba(255, 61, 94, 0.45); }
```

Max three visible; success dismisses at 4s, errors persist. The stack is `aria-live="polite"`, errors also `role="alert"`. Name the action ("Restarted api"). Never toast on load or on a poll.

## Badge and status

```css
.badge { display: inline-flex; align-items: center; gap: 6px; height: 20px; padding: 0 8px;
  border-radius: var(--radius-pill); font: 600 11px/1 var(--font-ui); white-space: nowrap; }
.badge[data-tone="success"] { color: var(--success-ink); background: rgba(46, 212, 127, 0.12); }
.badge[data-tone="warning"] { color: var(--warning-ink); background: rgba(240, 180, 41, 0.12); }
.badge[data-tone="danger"]  { color: var(--accent-red);  background: rgba(255, 61, 94, 0.12); }
.badge[data-tone="info"]    { color: var(--accent-blue-ink); background: rgba(77, 141, 255, 0.12); }
.badge[data-tone="neutral"] { color: var(--text-muted);  background: var(--row-hover); }
.badge::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
```

Dot plus word — "running", not a green blob. 20px tall, 12% fill, no border.

## Empty state and skeleton

```css
.empty { display: grid; justify-items: center; gap: 8px; padding: 40px 24px;
  border: 1px dashed var(--border-strong); border-radius: var(--radius-lg);
  background: var(--bg-inset); text-align: center; }
.empty h3 { margin: 0; font: 600 15px/1.4 var(--font-ui); color: var(--text-primary); }
.empty p { margin: 0; max-width: 46ch; font-size: 13px; color: var(--text-muted); }

.skeleton { position: relative; overflow: hidden; height: 12px; border-radius: var(--radius-sm);
  background: var(--row-hover-strong); }
.skeleton::after { content: ""; position: absolute; inset: 0;
  background: linear-gradient(90deg, transparent, rgba(255, 255, 255, 0.06), transparent);
  animation: skeleton-sweep 1.4s linear infinite; }
@keyframes skeleton-sweep { from { transform: translateX(-100%); } to { transform: translateX(100%); } }
@media (prefers-reduced-motion: reduce) { .skeleton::after { display: none; } }
```

Skeleton rows match the final row height and column count exactly, or the swap shifts layout. Both empty and error states carry a retry action.

## Settings form

```css
.form { display: grid; gap: 24px; max-width: 720px; }
.form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
.field { display: grid; gap: 6px; }
.field > label { font: 500 12px/1.3 var(--font-ui); color: var(--text-secondary); }
.field > .hint { font-size: 11px; color: var(--text-muted); }
.input, .select { height: 34px; padding: 0 10px; border: 1px solid var(--border-strong);
  border-radius: var(--radius-md); background: var(--bg-inset); color: var(--text-primary);
  font: 400 14px/1.5 var(--font-ui); }
.input:focus-visible, .select:focus-visible { outline: none; border-color: transparent;
  box-shadow: var(--focus-ring); }
.input[aria-invalid="true"] { border-color: var(--accent-red); }
@media (max-width: 768px) { .form-grid { grid-template-columns: 1fr; } }
```

Save is the single primary pill, disabled until dirty; acknowledgement is inline text plus a toast, not a second button.

## Shell

```css
.shell { display: grid; grid-template-columns: var(--shell-sidebar) minmax(0, 1fr); min-height: 100dvh; }
.sidebar { display: flex; flex-direction: column; gap: 4px; position: sticky; top: 0;
  height: 100dvh; padding: 16px 12px; border-right: 1px solid var(--border-subtle);
  background: var(--bg-panel); }
.nav-item { display: flex; align-items: center; gap: 10px; height: 40px; padding: 0 10px;
  border-radius: var(--radius-md); color: var(--text-secondary);
  font: 500 13px/1 var(--font-ui); text-decoration: none;
  transition: background 120ms ease, color 120ms ease; }
.nav-item:hover { background: var(--row-hover); color: var(--text-primary); }
.nav-item[aria-current="page"] { background: var(--glass-fill-strong); color: var(--text-primary);
  box-shadow: inset 2px 0 0 var(--accent-blue); }
.nav-item:focus-visible { outline: none; box-shadow: var(--focus-ring); }
.topbar { position: sticky; top: 0; z-index: 20; height: var(--shell-topbar);
  display: flex; align-items: center; gap: 12px; padding: 0 var(--content-pad);
  border-bottom: 1px solid var(--border-subtle);
  background: color-mix(in srgb, var(--bg-panel) 86%, transparent); backdrop-filter: blur(14px); }
```

Sidebar: wordmark, four nav items, a micro section label, engine status pinned bottom. Topbar: title/breadcrumb, search where the route needs it, refresh, theme toggle, transport pill. At ≤1024 the rail hides labels but keeps `aria-label` plus tooltips; at ≤768 the sidebar becomes an off-canvas drawer with a scrim and focus containment. The topbar never changes height or wraps.
