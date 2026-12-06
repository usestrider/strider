---
"@usestrider/browser": minor
---

An element with `display: contents` is now measured by what it renders, its children's boxes and its text's lines,
since it has no box of its own. Before, a pointer action on one waited for an action point it never found,
`scrollIntoView` didn't move, `toBeInViewport` never passed, and `boundingBox` returned `None`, as documented.
`boundingBox` now returns the bounds of what the element renders, and `None` only when it renders nothing. Actions
click the first piece that is drawn, scroll it into view (text inside a rotated, skewed, scaled or mirrored scroll
container included), and check it for stability and for clipping by scroll containers. `toBeInViewport` observes each
child with the browser's intersection observer, and its text through the element that holds it, so ancestor clipping
and frames count as they do for any element. An explicit `position` is measured from the top left of those bounds.
Element screenshot masks cover the same bounds.
