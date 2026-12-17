---
"@usestrider/browser": patch
---

Scrolling an explicit `position` (or `targetPosition`) into view, or scrolling a covered explicit position aside, now
aims at a whole viewport pixel inside the visible interval whenever that interval contains one (and clamps `end`
alignment to the interval's start when the interval is narrower than a pixel). On Firefox, where scroll offsets retain
sub-pixel fractions while pointer events are delivered at whole CSS pixels, centering an explicit position in an
odd-sized viewport or scroll container previously landed at a half-pixel and shifted the delivered `offsetX`/`offsetY`
by 1 px.
