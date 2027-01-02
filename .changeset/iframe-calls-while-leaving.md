---
"@usestrider/browser": patch
---

On Chromium, a page is no longer dropped from the back/forward cache because Strider ran script in a cross-site iframe or worker as the page was left, such as for a routed WebSocket closing there.
