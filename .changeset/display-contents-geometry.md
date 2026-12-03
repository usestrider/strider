---
"@usestrider/browser": patch
---

An element with `display: contents` has no box of its own, and Strider measured it by that missing box, so a pointer
action on one waited for an action point it never found, `scrollIntoView` didn't move, `toBeInViewport` never passed,
and `boundingBox` returned `None`. Such an element is now measured by what it renders, its children's boxes and its
text's lines: actions click the first of them, scroll it into view (text inside a transformed scroll container
included), and check it for stability and for clipping by scroll containers; `toBeInViewport` reads its ratio from
them, and `boundingBox` and element screenshot masks use their bounds. An explicit `position` is measured from the top
left of those bounds.
