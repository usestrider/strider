---
"@usestrider/browser": patch
---

A pointer action whose target is in view but covered, as by a fixed or sticky header the page was scrolled under, now
scrolls the target with the next alignment of `end`, `center`, and `start`, on both axes and instantly, and checks
again, instead of waiting in place until it fails with `Covered`. The cycle carries across the action's rounds, and a
cover no alignment escapes still fails with `Covered` at the deadline. With `checks: { inViewport: false }` nothing
scrolls, as before.
