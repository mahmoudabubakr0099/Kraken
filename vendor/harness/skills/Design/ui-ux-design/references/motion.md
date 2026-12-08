# Motion

The interface animates when it appears, then it is still. Polling, filtering and sorting update in place; nothing replays an entrance because a number changed.

| Event | Duration | Easing |
| --- | --- | --- |
| Card / row entrance | 320ms | `cubic-bezier(.22,.61,.36,1)` |
| Nav stagger | 40ms × ≤6 | same |
| Page transition | 280ms | same |
| Hover / press | 120ms / 90ms | `ease-out` |
| Toast in / out | 180 / 140ms | `ease-out` |
| Dialog in / out | 200 / 140ms | `ease-out` |
| Total entrance | ≤1600ms | — |

One sequence per session: a `sessionStorage` flag suppresses the shell and card entrance after the first mount.

## Variants

```tsx
import type { Variants } from "motion/react";

export const EASE: [number, number, number, number] = [0.22, 0.61, 0.36, 1];

export const fadeUp: Variants = {
  hidden: { opacity: 0, y: 10 },
  show: { opacity: 1, y: 0, transition: { duration: 0.32, ease: EASE } },
};

/** delay = Math.min(i, 5) * 0.04 when computing manually */
export const stagger = (child = 0.04, delay = 0.06): Variants => ({
  hidden: {},
  show: { transition: { staggerChildren: child, delayChildren: delay } },
});

export const navItem: Variants = { hidden: { opacity: 0, x: -6 }, show: { opacity: 1, x: 0 } };
export const dialog: Variants = {
  initial: { opacity: 0, scale: 0.97 },
  animate: { opacity: 1, scale: 1, transition: { duration: 0.2, ease: EASE } },
  exit: { opacity: 0, scale: 0.98, transition: { duration: 0.14 } },
};
export const toast: Variants = {
  initial: { opacity: 0, y: 12, scale: 0.98 },
  animate: { opacity: 1, y: 0, scale: 1, transition: { duration: 0.18, ease: EASE } },
  exit: { opacity: 0, y: 8, transition: { duration: 0.14 } },
};
```

```tsx
<motion.ul variants={stagger()} initial="hidden" animate="show">
  {items.map((item) => (
    <motion.li key={item.id} variants={fadeUp} layout>{item.name}</motion.li>
  ))}
</motion.ul>
```

Keys must be domain ids — never indexes, never a serialised snapshot, or every poll remounts the list and replays the entrance. `layout` belongs to filter/sort results, not polling rows.

## Page transitions

App Router `template.tsx` remounts on navigation, so it is the right place for enter-only motion:

```tsx
"use client";
import { motion } from "motion/react";
import { EASE } from "@/components/shell/motion";

export default function Template({ children }: { children: React.ReactNode }) {
  return (
    <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.28, ease: EASE }}>
      {children}
    </motion.div>
  );
}
```

Never wait for an exit before the next route mounts: RSC swaps will not deliver one reliably, and the delay feels broken.

## AnimatePresence

```tsx
<AnimatePresence>
  {open && (
    <motion.div key="dialog" className="scrim" variants={dialog}
      initial="initial" animate="animate" exit="exit">
      <div role="dialog" aria-modal="true" aria-labelledby="dlg-title" className="dialog">…</div>
    </motion.div>
  )}
</AnimatePresence>

<AnimatePresence initial={false}>
  {toasts.map((t) => (
    <motion.div key={t.id} variants={toast} initial="initial" animate="animate" exit="exit" layout>…</motion.div>
  ))}
</AnimatePresence>
```

`initial={false}` stops a queued toast from replaying its siblings' entrance. `mode="popLayout"` is fine for a filtered list; `mode="wait"` is wrong around a route.

## Reduced motion

Three layers, because any one can be bypassed:

```tsx
import { MotionConfig, useReducedMotion } from "motion/react";
<MotionConfig reducedMotion="user">{children}</MotionConfig>;

const reduce = useReducedMotion();
const transition = reduce ? { duration: 0.001 } : { duration: 0.32, ease: EASE };
```

```css
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 1ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 1ms !important;
    scroll-behavior: auto !important;
  }
  .skeleton::after { display: none; }
}
```

Reduced motion removes transforms rather than shortening them: end states land instantly, the atmosphere is a static gradient, skeletons are a flat tint.

## Performance limits

- Animate `opacity` and `transform` only; never width/height/top/left on a polling table.
- Cap simultaneous animated elements near 20; no per-row stagger beyond the first screenful of 6.
- Never animate `backdrop-filter`, `box-shadow` or `filter` on large surfaces.
- No `requestAnimationFrame` loops, infinite glows or scroll parallax in operational views.
- Check at 4× CPU throttle: entrance ≤1.6s, no frame over 16ms after first paint.
