---
"@usestrider/browser": patch
---

A pointer action with an explicit `position`, or a drag with a `targetPosition`, now scrolls that point into view
inside scrollers where it timed out with nothing done: ones turned far enough that scrolling one way moves the point
mostly the other, such as by a quarter turn or 45 degrees, or inside a box turned like that. Text of a
`display: contents` element is also scrolled into view in a skewed box that scrolls one way only.
