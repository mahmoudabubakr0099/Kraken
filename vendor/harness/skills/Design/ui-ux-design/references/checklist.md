# Pre-ship checklist

Pass/fail per row — "looks fine" is not a result. Measure contrast against the surface actually behind the text, and test with the keyboard, not only the pointer.

| # | Gate | Pass bar | How to verify |
| --- | --- | --- | --- |
| 1 | Tokens only | no hex/rgb literals outside the token block | grep `#` and `rgb(` in components |
| 2 | Text contrast | 4.5:1 body/labels; 3:1 at ≥24px or 19px bold | measure every used pair |
| 3 | Non-text contrast | 3:1 borders, icons, dots, focus ring | against adjacent surface |
| 4 | Focus | 2px gap + 2px ring on every control, never removed | tab-only pass + screenshot |
| 5 | Targets | ≥24×24px, 32px preferred, row actions ≥28px | pointer and touch |
| 6 | Keyboard | row actions reachable, dialog traps, Esc closes, focus returns | keyboard-only pass |
| 7 | Reduced motion | durations 1ms, transforms gone, atmosphere static | OS setting + devtools |
| 8 | Both themes | no invisible text, no glow band in light | toggle, recheck 2–4 |
| 9 | Breakpoints | 1440 and 390 correct; rail at 1024; drawer at 768 | resize with real content |
| 10 | Data stability | no shift or entrance replay on refresh; tabular figures | poll 3×, diff screenshots |
| 11 | Loading | skeleton matches final row height and columns | throttle network |
| 12 | Empty / error | both explain and offer retry | stop the API, reload |
| 13 | Console | zero errors, zero React key warnings | devtools + production preview |
| 14 | Motion budget | entrance ≤1.6s at 4× CPU; transform/opacity only | performance panel |
| 15 | Atmosphere | fixed, `pointer-events:none`, ≤12%, never under text | inspect stacking |
| 16 | Assets | no unlicensed render/video/brand; OFL notices present; images sized | asset + license audit |
| 17 | Semantics | real button/table/dialog, bound labels, live region on toasts | accessibility tree |

Sign-off: *checked 1–17 at 1440×900 and 390×844, dark and light, Chrome plus one non-Chromium browser; screenshots attached.*
