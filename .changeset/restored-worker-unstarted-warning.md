---
"@usestrider/browser": patch
---

Chromium: Strider now logs a warning where a dedicated worker hasn't started 5 seconds after its page was restored from the back/forward cache. Chromium can leave a worker that was starting as its page was left stuck; reloading that page starts it again. The warning can miss such a worker, or name one that the page before started as it was left.
