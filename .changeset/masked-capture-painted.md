---
"@usestrider/browser": patch
---

A screenshot with masks or a `style` now waits until each frame it drew into has rendered what it drew before taking the image, and, up to 5 seconds for each, until each has rendered without it before returning. On Chromium, a cross-site iframe renders in a process of its own, so its masks could be missing from the image, or still show in the next capture that drew nothing; a capture beyond the viewport, such as a full page, now grows the viewport to its area until its drawings are removed, so an iframe below the fold renders them too, and the page sees that resize. A hidden frame, a frame that doesn't answer within the 5 seconds, and, on Firefox and WebKit, a frame outside the viewport aren't waited for. A page that replaces `IntersectionObserver` no longer breaks a masked capture, an in-viewport assertion, or scrolling an element into view on WebKit.
