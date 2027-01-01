---
"@usestrider/browser": patch
---

On Chromium, connecting to a browser no longer lists the dedicated workers of documents in the back/forward cache as
the current page's, and going back or forward lists those of the restored document.
