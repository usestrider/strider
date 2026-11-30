---
"@usestrider/browser": patch
---

Locator expectations' rounds in the page, `toBeInViewport`'s included, now end at their cap on the first animation
frame past it, rather than when their timer fires. A host that fires a page's timers late, as GitHub's hosted macOS
runners do by up to 75 ms, made each round run late by as much, which used up the time left for its reply before
the deadline. The timer still ends a round in a page that renders no frames.
