---
"@usestrider/browser": patch
---

A pointer action that times out with `checks: { inViewport: false }` now says why, in two cases whose hints were wrong.
With no part of the element in view, it no longer says the element was scrolled into view, since nothing was scrolled.
With an explicit `position` outside the viewport, it no longer says another element covers the point. Both now say that
the element has no action point in the viewport, that the check is off, and that nothing was scrolled into view. The
second records `OutsideViewport` in the timeout's history where it recorded `Covered`. Which actions succeed or wait is
unchanged.
