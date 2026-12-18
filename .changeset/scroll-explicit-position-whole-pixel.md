---
"@usestrider/browser": patch
---

Scrolling an explicit `position` (or `targetPosition`) into view, or scrolling a covered explicit position aside, now
aims at a whole pixel on the top-level page viewport grid whose frame-local coordinate lies inside the visible interval
whenever one fits (and clamps `end` alignment to the interval's start when the interval is narrower than a pixel). On
Firefox, where scroll offsets retain sub-pixel fractions while pointer events are delivered at whole CSS pixels on the
page grid, centering an explicit position in an odd-sized viewport, scroll container, or fractionally positioned frame
previously landed on a half-pixel and shifted the delivered `offsetX`/`offsetY` by 1 px.
