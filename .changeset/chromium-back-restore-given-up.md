---
"@usestrider/browser": patch
---

Chromium: `page.back()`, `page.forward()`, and a history move the page makes no longer fail with `NavigationSuperseded`
when Chromium gives up on restoring the cached page and loads it instead, as when another tab's `alert()` holds one of
its iframes. The navigation is reported as `Committed`.
