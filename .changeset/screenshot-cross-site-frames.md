---
"@usestrider/browser": patch
---

The capability table has `screenshot.crossSiteFrames`, partial on Chromium, where a screenshot shows an iframe from another site as that iframe last drew. On WebKit, a page that replaces `IntersectionObserver` no longer breaks `Expect.toBeInViewport` or an action's check on an element inside a scroller.
