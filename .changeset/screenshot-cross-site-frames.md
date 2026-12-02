---
"@usestrider/browser": patch
---

The capability table has `screenshot.crossSiteFrames`, partial on Chromium: a frame from another site shows in a screenshot as its renderer last drew it, so a mask, `style` or hidden caret there may not show. `Page.screenshot` says so in its Gotchas. On WebKit, a page that replaces `IntersectionObserver` no longer breaks `Expect.toBeInViewport` or an action's check on an element inside a scroller.
