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
ancestors, the overflow clip is approximate when that element is rotated or skewed, and under a `clip-path` a hit test
probes the centre of each line's remaining part after that element's native intersection and overflow clip, so
`pointer-events: none` on that element hides the text, and where the browser's observer doesn't clip a target by its own
`clip-path` (Firefox and WebKit) or a non-rectangular clip leaves that part's centre inside or outside the shape, that
remaining part counts as wholly shown or wholly hidden; text in a container that
scrolls on one axis only and is both skewed and turned in 3D under perspective, or, on WebKit, skewed by an SVG
`transform` attribute, may not be scrolled into reach. An explicit `position` is measured from the top left of
those bounds. Screenshot `mask` boxes cover the same bounds.
