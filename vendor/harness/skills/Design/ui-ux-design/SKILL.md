---
name: UiUxDesign
description: "Design or restyle web UI — sites, landing pages, dashboards, admin consoles, design systems, themes and tokens. Use when asked to design a site or UI, make it look good, build or extend a design system, design a landing page, design a dashboard UI, choose a theme, define tokens, or add motion — and when a page needs hierarchy, contrast, spacing, density or responsive fixes."
---

# UI/UX Design — dark-first product UI

A reusable language: near-black canvas, glass panels on 1px hairlines, a restrained red/blue/magenta bottom glow, gradient display type, motion that plays once. Derived from a crypto-finance hero, hardened for dense software. Keep the mechanics (tokens, contrast, atmosphere policy, motion budget); replace the flavour per client.

## When to use

"Design a site/UI", "make it look good", "polish this page", "set up a design system", "define tokens", "pick a dark theme", "design a landing page", "dashboard UI", "add motion", or any contrast/responsive audit. Not for inventing brand identity or copying third-party assets.

## Eight principles

1. **Depth from edges, not shadows.** A hairline on a near-black step is a surface; shadows are for overlays only.
2. **One primary action per view.** One filled pill; everything else outline, ghost or icon.
3. **Type carries hierarchy.** ≤5 sizes per screen, nothing under 11px, weights 300–600.
4. **Glass has rules.** Over atmosphere or media only; never behind text, tables, forms. Text surfaces ≥92% opaque.
5. **Atmosphere is background.** Fixed, `pointer-events:none`, bottom 42vh, ≤12%, masked at the top.
6. **Motion is an entrance.** One sequence per session (≤1.6s); refreshes never replay it; no rAF loops.
7. **Numbers are data.** Tabular figures, mono IDs, right-aligned metrics, stable column widths.
8. **Accessibility is a token.** Contrast, focus, targets, reduced motion designed in and verified.

## Tokens

Dark default, light as a full sibling. Full block, contrast table, gradients: [palette](references/palette.md).

| Token | Dark | Light | Use |
| --- | --- | --- | --- |
| `--bg-base` | `#05060B` | `#F6F7FB` | canvas |
| `--bg-panel` | `#0A0D15` | `#FFFFFF` | shell, table head |
| `--bg-card` | `#0F131C` | `#FFFFFF` | cards, dialogs, forms |
| `--bg-inset` | `#070910` | `#F1F3F8` | inputs, wells |
| `--text-primary` | `#F4F6FB` | `#0B0E16` | headings, values |
| `--text-secondary` | `#A9B2C4` | `#3D4657` | body, cells |
| `--text-muted` | `#727C92` | `#5A6478` | metadata |
| `--border-subtle` | `#1B2130` | `#DFE3EC` | hairlines |
| `--border-strong` | `#2A3247` | `#C9D0DE` | inputs, dialogs |
| `--accent-blue` | `#4D8DFF` | `#2E6BFF` | links, focus, rim |
| `--accent-red` | `#FF3D5E` | `#D61E3C` | destructive, rim |
| `--accent-magenta` | `#D946EF` | `#A21CC4` | highlight, rim |
| `--success` | `#2ED47F` | `#2ED47F` | running |
| `--warning` | `#F0B429` | `#F0B429` | degraded |

Also declare the `--glass-*`, `--row-hover`, `--focus-ring`, `--overlay-shadow` and `--on-accent` tokens. Light-theme status *text* uses the `-ink` variants so it clears 4.5:1.

## Type

Inter for UI, Inter Display ≥28px, Poppins for wordmark and the single CTA, JetBrains Mono for IDs. All SIL OFL 1.1. Details: [type-space](references/type-space.md).

| Role | Spec | Notes |
| --- | --- | --- |
| Stat numeral | 40 / 1.05, 300 | tabular, one per card |
| Page title | 28 / 1.25, 600 | Inter Display |
| Section | 20 / 1.3, 600 | sentence case |
| Card title | 15 / 1.4, 600 | truncate |
| Body | 14 / 1.5, 400 | 68ch in prose |
| Label | 12 / 1.3, 500 | controls, chips |
| Micro | 11 / 1.25, 600 | uppercase, +0.06em |
| Mono | 12.5 / 1.45, 400 | ids, digests |

Hero sizes (48–72px, sheen allowed) exist only on marketing pages.

## Spacing and radii

Space on a 4px base: **4 8 12 16 24 32 48 64**; component padding 12–16, sections 24–32, gutters 24 (16 mobile). Radii **4 6 8 12 16 999**. Elevation is a border plus one inset highlight; `0 16px 40px rgba(0,0,0,.55)` belongs to overlays only. Rows 40px, header 32px, topbar 56px.

## Glass

```css
.glass {
  background: var(--glass-fill);
  border: 1px solid var(--glass-border);
  border-radius: var(--radius-xl);
  backdrop-filter: var(--glass-blur);
  -webkit-backdrop-filter: var(--glass-blur);
}
/* dark  fill .05/.08, border rgba(255,255,255,.10), blur(18px) saturate(140%)
   light fill rgba(255,255,255,.72), border rgba(11,14,22,.08), blur(16px) */
```

Data surfaces stay solid or ≥92% opaque; translucency under a 40px row is the fastest way to destroy legibility.

## Atmosphere

```css
.atmosphere {
  position: fixed; inset: auto 0 0 0; height: 42vh; z-index: 0;
  pointer-events: none; opacity: 0.12;
  background:
    radial-gradient(60% 90% at 22% 100%, rgba(255, 61, 94, 1), transparent 70%),
    radial-gradient(55% 85% at 52% 100%, rgba(77, 141, 255, 1), transparent 70%),
    radial-gradient(50% 80% at 80% 100%, rgba(217, 70, 239, 1), transparent 70%);
  -webkit-mask-image: linear-gradient(to top, #000 0%, transparent 100%);
  mask-image: linear-gradient(to top, #000 0%, transparent 100%);
}
```

The layer is 12% opaque, so no composited pixel exceeds 12% alpha. Light theme gets a 6% radial wash, no rim; no globe, no video. Never behind tables, forms or body text.

## Layout

```css
.shell {
  display: grid;
  grid-template-columns: var(--shell-sidebar, 248px) minmax(0, 1fr);
  min-height: 100dvh;
}
.sidebar { position: sticky; top: 0; height: 100dvh; border-right: 1px solid var(--border-subtle); }
.topbar { position: sticky; top: 0; height: 56px; display: flex; align-items: center;
          gap: 12px; padding: 0 24px; border-bottom: 1px solid var(--border-subtle); z-index: 20; }
.content { min-width: 0; padding: 24px; }
@media (max-width: 1280px) { :root { --shell-sidebar: 224px; } }
@media (max-width: 1024px) { :root { --shell-sidebar: 72px; } .nav-label { display: none; } }
@media (max-width: 768px)  { .shell { grid-template-columns: 1fr; } .content { padding: 16px; } }
```

Breakpoints **1440/1280/1024/768/390**; sidebar 248 → 224 → 72px rail → drawer; no max-width on ops pages, 68–72ch on prose.

## Components

Full recipes: [components](references/components.md). Non-negotiables: row actions on `:hover` **and** `:focus-within`; 420px confirm dialog with focus trap and Esc; toasts bottom-right, max 3, errors persist; skeletons instead of spinners; empty and error states both retry.

```css
.btn-primary {
  display: inline-flex; align-items: center; gap: 8px; height: 34px; padding: 0 16px;
  border: 0; border-radius: 999px; background: var(--text-primary); color: var(--bg-base);
  font: 600 13px/1 var(--font-ui); cursor: pointer;
  transition: transform 90ms ease, opacity 120ms ease;
}
.btn-primary:focus-visible { outline: none; box-shadow: var(--focus-ring); }
.btn-primary:hover { opacity: 0.9; }
.btn-primary:active { transform: translateY(1px) scale(0.99); }

.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--text-muted); flex: none; }
.dot[data-state="running"] { background: var(--success); }
.dot[data-state="paused"]  { background: var(--accent-blue); }
```

## Motion

```tsx
export const EASE: [number, number, number, number] = [0.22, 0.61, 0.36, 1];
export const fadeUp = { hidden: { opacity: 0, y: 10 }, show: { opacity: 1, y: 0, transition: { duration: 0.32, ease: EASE } } };
```

Nav stagger 40ms capped at 6, page transition 280ms, hover 120ms, press 90ms, toast 180/140ms, dialog 200/140ms. Drive it with `MotionConfig reducedMotion="user"`, `AnimatePresence` for dialogs and toasts, the same curve in CSS transitions, and stable keys so polling never remounts a list. [motion](references/motion.md).

## Accessibility gates

| Gate | Bar | Verify |
| --- | --- | --- |
| Text | 4.5:1; 3:1 at ≥24px | measure token pairs |
| Non-text | 3:1 borders, icons, dots, ring | against adjacent surface |
| Focus | visible 2px gap + 2px ring | keyboard-only pass |
| Targets | ≥24px, 32px preferred | pointer and touch |
| Semantics | real button/table/dialog, bound labels | accessibility tree |
| Motion | reduced-motion honoured, nothing essential animated | OS setting |
| Announce | toasts polite, errors assertive | DOM + screen reader |

`--text-muted` clears 4.5:1 on base and panel but sits near 4.4:1 on cards: use `--text-secondary` for anything essential there.

## Responsive

Design 1440 first, verify 390 before shipping. Rail at 1024, drawer at 768, drop secondary table columns before shrinking all, stack labelled rows below 768, KPI 2-up at 390, targets ≥24px on touch.

## Do / don't

| Do | Don't |
| --- | --- |
| One filled primary | Three equal-weight coloured buttons |
| Hairlines for depth | Heavy shadows on cards |
| Tabular live values | Digits that reflow each poll |
| Glass over atmosphere | `backdrop-filter` behind text/tables |
| Entrance once, then still | Loops, pulsing glows, rAF ornaments |
| Tokens for colour | Hex literals in components |
| Dot **and** label | Colour as the only state signal |

## Adaptation

**(a) Marketing.** Hero 48–72px Inter Display with sheen, one Poppins CTA, atmosphere full-height, original or no globe, sections alternating solid/glass, stagger capped at 6, image dimensions set to avoid CLS.

**(b) Dense ops.** No hero; atmosphere behind empty states only. 248px shell, 56px topbar, 40px rows, mono IDs, 40px stat numerals. Glass confined to the shell; polling never animates; every mutation is confirm → busy → toast → refetch.

**(c) Content.** Prose 68ch at 16–17px/1.6, `--bg-panel` article surface, no glass, TOC sidebar ≥1024, atmosphere on the index only, transform-only reading progress.

## References

[palette](references/palette.md) · [type-space](references/type-space.md) · [components](references/components.md) · [motion](references/motion.md) · [provenance](references/provenance.md) · [checklist](references/checklist.md)
