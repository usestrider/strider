---
"@usestrider/browser": patch
---

Chromium and Firefox: a page restored from the back/forward cache now has the WebSocket routes and observations
registered then. Those registered before it was left keep working, ones added while it was cached apply, and removed
ones no longer do.

On Chromium, an observation could also fail with `EventOverflow` when a page with a cross-site iframe was left.
