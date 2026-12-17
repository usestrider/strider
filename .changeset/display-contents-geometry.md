---
"@usestrider/browser": minor
---

An element with `display: contents` is now measured by what it renders, its children's boxes and its text's lines,
since it has no box of its own. Before, a pointer action on one waited for an action point it never found,
`scrollIntoView` didn't move, `toBeInViewport` never passed, and `boundingBox` returned `None`, as documented.
`boundingBox` now returns the bounds of what the element renders, and `None` only when it renders nothing. Actions
click the first piece that is reachable, scroll it into view (text inside a rotated, scaled or mirrored scroll
container included), and check it for stability and for clipping by scroll containers. `toBeInViewport` observes each
child with the browser's intersection observer, and its text through the nearest element with a box that holds it,
within that element's own overflow and `clip-path`. Text that overflows that element's box isn't clipped by its
ancestors, the overflow clip is approximate when that element is rotated or skewed, and under a `clip-path` each line
counts as wholly shown or hidden, and `pointer-events: none` on that element hides the text; text in a skewed container
that scrolls on one axis only may not be scrolled into reach. An explicit `position` is measured from the top left of
those bounds. Screenshot `mask` boxes cover the same bounds.
