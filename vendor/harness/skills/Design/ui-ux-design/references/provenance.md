# Provenance and licensing

## Origin

The direction came from a **user-supplied brief and screenshot of a crypto-finance hero** ("Vaultra"): near-black canvas, a particle globe over a red/blue/magenta rim, glass, hairlines, gradient type, restrained entrance motion. That brief is the only source — no stylesheet, Figma file or repository was provided. A published shadcn-style reference under the same name returned **HTTP 404**, so no third-party code was read or adapted.

## What is original

Token names and values (including the light theme, `-ink` variants and `--on-accent`), every CSS snippet, the component recipes, layout rules, contrast measurements, motion timings, the three-radial atmosphere, and the optional wireframe globe (plain SVG circles and meridians) are original work.

## What must not be reused

The Vaultra globe render, any video loop, the brand marks, the wordmark and the marketing copy were **not licensed for reuse**. Do not embed the render or a poster frame, trace the mark, or reuse headlines; do not present a build as Vaultra. Rebuild the motif instead: a dim bottom rim plus an SVG wireframe at 6–10% stroke, never video on an always-on surface.

## Fonts

| Family | License | Notice to keep |
| --- | --- | --- |
| Inter / Inter Display | SIL OFL 1.1 | © The Inter Project Authors |
| Poppins | SIL OFL 1.1 | © Indian Type Foundry |
| JetBrains Mono | SIL OFL 1.1 | © JetBrains s.r.o. |

OFL 1.1 allows bundling and commercial use while the copyright and license notices travel with the font files, and forbids selling the fonts alone. Keep `OFL.txt` per family, or the package notice when loading via `next/font`.

## Swapping in a client palette

Keep the roles, replace the values:

1. Set the four canvas steps of one hue, plus the light set.
2. Re-derive the three text colours and measure all twelve foreground/surface pairs; demote anything under 4.5:1.
3. Choose one informational, one destructive, one highlight accent; derive 12% fills, 35% borders and `-ink` text variants.
4. Re-tune the rim to the new accents; opacity ≤12%, masked at the top.
5. Leave radii, spacing, the type ramp and motion timings alone — they are what make it feel like one product.
6. Re-run [checklist](checklist.md) in both themes; light fails first.
