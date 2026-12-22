---
"@usestrider/browser": minor
---

A pointer action at an explicit `position` now waits with `OutsideViewport` while that point lies outside the
viewport or a parent frame, as on a fixed element partly off the screen, when `inViewport` is on (its default), even
with `receivesPointer` disabled. Before, the action took part of the element being in view as enough and dispatched
its input at the offscreen point, where Firefox and stock WebKit refuse it. `dragTo`'s drop point, whose checks always
include `inViewport`, waits the same way. A call that dispatched at such a point now fails with `Timeout` at its
deadline.

`dragTo` now checks its target in a `trial` and in a drag with `html: "synthetic"` too, before any event, where it
checked it only before a native drag's input. A synthetic drag's events carry the points those checks found, where
they carried the centre of each whole box, outside the viewport for a target partly out of view. A drag whose target
isn't ready records why in its timeout's history, where it recorded `NoMatch`. An explicit point in a scroller
with less than a scroll step of it in view, or scaled so that a scroll step moves the point less than a pixel, is
scrolled into that part on every browser, including where the scroller snaps to set positions, where it could land
just outside it, or not move, and wait until the deadline.
