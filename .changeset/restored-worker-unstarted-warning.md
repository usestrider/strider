---
"@usestrider/browser": patch
---

Chromium: Strider now logs a warning where a dedicated worker of a page restored from the back/forward cache hasn't started 5 seconds after the restore. Chromium can leave a worker that was starting as its page was left stuck; reloading the page starts it again.
