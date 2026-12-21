---
"@usestrider/browser": patch
---

A locator action on an element larger than its scroller now takes fewer rendering updates. Its check recognizes the
element as shown inside the scroller at once, rather than waiting a rendering update on each sample to observe it, and
an explicit `position`'s point is scrolled into view before stability is sampled, so stability is sampled once rather
than once before that scroll and again after it. A click at an explicit position on such an element no longer runs
past a one-second deadline on a page whose frames come about 100 ms apart.
