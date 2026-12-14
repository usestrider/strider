---
"@usestrider/browser": patch
---

A pointer action with an explicit `position`, or a drag with a `targetPosition`, now scrolls that point into view, in
the page and in each scrolling ancestor, instead of aligning the element as a whole. A point far inside an element
larger than the viewport, which no alignment of the element reached, no longer times out. A point already in view
scrolls nothing. To scroll one that isn't, each ancestor with more content than fits is tried by scrolling it, and
put back when that brings the point no closer, so a `scroll` listener on it can run even when it ends where it started.
