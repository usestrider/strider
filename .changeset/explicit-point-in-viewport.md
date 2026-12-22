---
"@usestrider/browser": minor
---

A pointer action at an explicit `position`, and `dragTo`'s `targetPosition`, now waits with `OutsideViewport` while
that point lies outside the viewport or a parent frame, as on a fixed element partly off the screen, even with
`receivesPointer` disabled. Before, the action took part of the element being in view as enough and dispatched its
input at the offscreen point, where Firefox and stock WebKit refuse it. A call that dispatched there now fails with
`Timeout` at its deadline.
