# Palette, tokens and gradients

Dark is default, light is a full sibling under the same semantic names, so a component written against `--bg-card` flips without a conditional. Contrast numbers below are measured, not eyeballed.

## Token block

```css
:root {
  color-scheme: dark;
  --bg-base: #05060B;  --bg-panel: #0A0D15;
  --bg-card: #0F131C;  --bg-inset: #070910;
  --text-primary: #F4F6FB; --text-secondary: #A9B2C4; --text-muted: #727C92;
  --border-subtle: #1B2130; --border-strong: #2A3247;
  --accent-blue: #4D8DFF; --accent-red: #FF3D5E; --accent-magenta: #D946EF;
  --success: #2ED47F; --warning: #F0B429;
  --accent-blue-ink: #4D8DFF; --success-ink: #2ED47F; --warning-ink: #F0B429;
  --on-accent: #05060B;              /* label on filled red/blue/magenta */
  --glass-fill: rgba(255, 255, 255, 0.05);
  --glass-fill-strong: rgba(255, 255, 255, 0.08);
  --glass-border: rgba(255, 255, 255, 0.10);
  --glass-blur: blur(18px) saturate(140%);
  --row-hover: rgba(255, 255, 255, 0.04);
  --row-hover-strong: rgba(255, 255, 255, 0.06);
  --focus-ring: 0 0 0 2px var(--bg-base), 0 0 0 4px rgba(77, 141, 255, 0.85);
  --overlay-shadow: 0 16px 40px rgba(0, 0, 0, 0.55);
  --radius-xs: 4px; --radius-sm: 6px; --radius-md: 8px;
  --radius-lg: 12px; --radius-xl: 16px; --radius-pill: 999px;
  --space-1: 4px; --space-2: 8px; --space-3: 12px; --space-4: 16px;
  --space-5: 24px; --space-6: 32px; --space-7: 48px; --space-8: 64px;
  --shell-sidebar: 248px; --shell-topbar: 56px; --content-pad: 24px;
}

:root[data-theme="light"] {
  color-scheme: light;
  --bg-base: #F6F7FB; --bg-panel: #FFFFFF;
  --bg-card: #FFFFFF; --bg-inset: #F1F3F8;
  --text-primary: #0B0E16; --text-secondary: #3D4657; --text-muted: #5A6478;
  --border-subtle: #DFE3EC; --border-strong: #C9D0DE;
  --accent-blue: #2E6BFF; --accent-red: #D61E3C; --accent-magenta: #A21CC4;
  --accent-blue-ink: #1E4FD1; --success-ink: #0F7A46; --warning-ink: #8A5A00;
  --on-accent: #FFFFFF;
  --glass-fill: rgba(255, 255, 255, 0.72);
  --glass-fill-strong: rgba(255, 255, 255, 0.88);
  --glass-border: rgba(11, 14, 22, 0.08);
  --glass-blur: blur(16px) saturate(120%);
  --row-hover: rgba(11, 14, 22, 0.035);
  --row-hover-strong: rgba(11, 14, 22, 0.06);
  --focus-ring: 0 0 0 2px var(--bg-base), 0 0 0 4px rgba(46, 107, 255, 0.9);
  --overlay-shadow: 0 16px 40px rgba(11, 14, 22, 0.18);
}
```

When the OS preference should win, mirror the light block under `@media (prefers-color-scheme: light)` on `:root:not([data-theme])`. `--on-accent` is the label colour for filled accent buttons: near-black in dark (passes on red/blue/magenta), white in light (use `--accent-blue-ink` fills for small text on blue).

## Contrast pairs

| Dark foreground | Surface | Ratio | Verdict |
| --- | --- | --- | --- |
| `--text-primary` | `--bg-base` | 18.2:1 | AAA |
| `--text-secondary` | `--bg-base` | 9.5:1 | AAA |
| `--text-muted` | `--bg-base` | 4.8:1 | AA |
| `--text-muted` | `--bg-panel` | 4.6:1 | AA |
| `--text-muted` | `--bg-card` | 4.4:1 | metadata only |
| `--accent-blue` | `--bg-base` | 6.3:1 | AA |
| `--accent-red` | `--bg-base` | 5.9:1 | AA |
| `--accent-magenta` | `--bg-base` | 5.8:1 | AA |
| `--success` | `--bg-base` | 10.5:1 | AAA |

| Light foreground | Surface | Ratio | Verdict |
| --- | --- | --- | --- |
| `--text-primary` | `--bg-base` | 17.8:1 | AAA |
| `--text-secondary` | `--bg-base` | 9.0:1 | AAA |
| `--text-muted` | `--bg-base` | 5.5:1 | AA |
| `--accent-blue` | `#FFFFFF` | 4.2:1 | graphics + ring only |
| `--accent-blue-ink` | `#FFFFFF` | 6.3:1 | AA text |
| `--accent-red` | `#FFFFFF` | 4.7:1 | AA |
| `--accent-magenta` | `#FFFFFF` | 5.6:1 | AA |
| `--success` | `#FFFFFF` | 1.8:1 | dot/fill only |
| `--success-ink` | `#FFFFFF` | 5.1:1 | AA text |
| `--warning-ink` | `#FFFFFF` | 5.5:1 | AA text |

Consequences: status **text** on light uses `-ink`, while dot, border and 12% fill keep the raw hue; and `--text-muted` is a metadata colour — promote to `--text-secondary` whenever the string informs a decision.

## Gradients and glow

```css
/* bottom rim: layer is 12% opaque, so no pixel exceeds 12% alpha */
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

/* light theme: 6% wash at the top, never a rim */
.wash { position: fixed; inset: 0; z-index: 0; pointer-events: none;
  background: radial-gradient(70% 50% at 50% 0%, rgba(46, 107, 255, 0.06), transparent 70%); }

/* display sheen, >=20px only */
.sheen {
  background-image: linear-gradient(100deg, #FFE3EA 0%, #FFFFFF 40%, #F4F6FB 60%, #E9D5FF 100%);
  -webkit-background-clip: text; background-clip: text; color: transparent;
}
@media (forced-colors: active) { .sheen { background: none; color: CanvasText; } }

/* gradient hairline instead of a flat border */
.rim-panel { position: relative; border-radius: 16px; background: var(--bg-card); }
.rim-panel::after {
  content: ""; position: absolute; inset: 0; border-radius: inherit; padding: 1px;
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.14), rgba(255, 255, 255, 0.03) 40%, transparent);
  -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
  -webkit-mask-composite: xor; mask-composite: exclude;
  pointer-events: none;
}
```

Glow rides on the element that already owns the colour — `0 0 8px rgba(46,212,127,.45)` for a running dot, `0 0 12px rgba(77,141,255,.35)` for the active nav edge. Beyond 12px it reads as a game HUD.
