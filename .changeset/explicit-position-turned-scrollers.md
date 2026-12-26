---
"@usestrider/browser": patch
---

A pointer action with an explicit `position`, or a drag with a `targetPosition`, now scrolls that point into view
inside a scroller rotated by 45 degrees or more, such as by a quarter turn, or inside a box rotated that far. Before,
it timed out with nothing done.
