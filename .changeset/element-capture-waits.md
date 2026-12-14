---
"@usestrider/browser": minor
---

An element screenshot now waits, within its deadline, for the element to be visible and its box to hold still across
2 animation frames, and captures the box it measured, so an element just shown or still moving is captured as it
settles. It never scrolls; in a frame that renders nothing, as an iframe out of view on Chromium and Firefox, the box
is compared every 100 ms on a timer instead. The new `checks` option (`Page.ScreenshotChecks`) turns either wait off,
and with both off the element is measured once, as before; it is `InvalidInput` on an area that isn't an element.
Breaking: a capture of a locator that matches nothing waits to its deadline instead of failing at once with `NoMatch`,
and an element with no width or height times out as not visible instead of failing at once with `InvalidInput`,
unless `checks` turns the waits off.
