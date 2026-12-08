# Type, spacing, radii and elevation

## Families

```css
:root {
  --font-ui: "Inter", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --font-display: "Inter Display", "Inter", ui-sans-serif, system-ui, sans-serif;
  --font-brand: "Poppins", "Inter", ui-sans-serif, sans-serif;
  --font-mono: "JetBrains Mono", ui-monospace, "Cascadia Code", Consolas, monospace;
}
body { font-family: var(--font-ui); font-size: 14px; line-height: 1.5; -webkit-font-smoothing: antialiased; }
```

Inter carries UI and body, Inter Display is reserved for ≥28px, Poppins appears only in the wordmark and the one primary CTA, JetBrains Mono handles IDs and commands. Load via `next/font` or self-hosted WOFF2 — both keep the OFL notices. Without Inter Display, use Inter at ≥28px with `letter-spacing:-0.02em`; never stretch a weight. Three families maximum per view.

## Ramp

| Role | Spec | Tracking | Where |
| --- | --- | --- | --- |
| Hero | Display 48–72 / 1.02, 300 | `-0.03em` | marketing only, sheen allowed |
| Stat numeral | 40 / 1.05, 300, tabular | `-0.01em` | one KPI value per card |
| Page title | 28 / 1.25, 600 | `-0.02em` | one per route |
| Section | 20 / 1.3, 600 | `0` | group headers |
| Card title | 15 / 1.4, 600 | `-0.01em` | project, cluster, dialog |
| Body | 14 / 1.5, 400 | `0` | prose, cells, copy |
| Label | 12 / 1.3, 500 | `0.01em` | controls, chips |
| Micro | 11 / 1.25, 600 | `0.06em` + uppercase | column heads, eyebrows |
| Mono | 12.5 / 1.45, 400 | `0` | ids, images, commands |

Hard limits: nothing below 11px, ≤5 sizes per viewport, weights only 300/400/500/600, no gradient text under 20px, uppercase only for labels of four words or fewer.

## Numerals

```css
.tnum { font-variant-numeric: tabular-nums; font-feature-settings: "tnum" 1; }
```

Every value that can change while the page is open uses tabular figures with a fixed minimum column width, so `9%` → `10%` does not shift the layout. IDs truncate from the middle (`sha256:9f2c…a71b`) in mono at 12.5px and never wrap. Prose keeps proportional figures — tabular digits in a paragraph look like a spreadsheet leak.

## Spacing

4px base: `4 8 12 16 24 32 48 64`. Component padding 12–16, intra-group gap 8–12, section gap 24–32, page gutter 24 (16 below 768). Rows 40px, table headers 32px, toolbars 48px, topbar 56px. Density is a feature: if an ops screen shows fewer than a dozen facts without scrolling, it is too airy.

## Radii and elevation

| Radius | Use |
| --- | --- |
| 4px | tags, kbd |
| 6px | inline code, port links |
| 8px | inputs, menu rows, row highlight |
| 12px | inner cards, menus, toasts |
| 16px | panels, dialogs, KPI cards |
| 999px | pills, badges, dots, avatars |

```css
.elev-1 { border: 1px solid var(--border-subtle); }
.elev-2 { border: 1px solid var(--border-strong); box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.06); }
.elev-3 { border: 1px solid var(--border-strong); box-shadow: var(--overlay-shadow); } /* overlays only */
```

Elevation is a border change plus one inset highlight; only dialogs, toasts and popovers get the overlay shadow. Shadows on ordinary cards flatten the difference between surface and floating layer.

## Wrapping

Prose caps at 68–72ch, table cells truncate with ellipsis and expose the value via `title`, titles clamp to two lines, button labels never wrap (shorten them), hyphens off, `text-wrap: balance` only on headings of three lines or fewer.
