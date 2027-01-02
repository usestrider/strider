---
"@usestrider/browser": patch
---

On Chromium, Strider now holds script calls into cross-site iframes and workers once it sees the page switching documents. This reduces back/forward cache evictions when a routed WebSocket closes as the page is left.
