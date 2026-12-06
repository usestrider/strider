---
"@usestrider/browser": minor
---

An element screenshot now captures the smallest rectangle of whole CSS pixels that holds the element's box, to
within a thousandth of a pixel: from the floor of its left and top edges to the ceiling of its right and bottom ones,
at least one pixel on each side. Before, an element with fractional edges lost its last row and column: Chromium and
Firefox truncated the size, and WebKit rounded the position and the size separately, so a 50.51×21.8 box came out
50×21 instead of 51×22. A `clip` is still captured as given.

An element whose box has no width or height now fails with `InvalidInput` naming `area`, before anything is captured,
on every browser. Before, WebKit captured it as a 1×1 image, and Chromium and Firefox failed with the browser's own
error.
