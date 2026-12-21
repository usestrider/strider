---
"@usestrider/browser": patch
---

Restore Chromium’s dedicated workers in `page.workers` when a history traversal returns a page from the back/forward cache. Surviving workers keep their JavaScript state and receive fresh handles. Earlier worker handles stay closed.
