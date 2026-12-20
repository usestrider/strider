---
"@usestrider/browser": patch
---

On Chromium, `page.back()` and `page.forward()` report `Restored` when a document restored from the back/forward cache starts another navigation in its `pageshow` handler. The handler's navigation has its own outcome.
