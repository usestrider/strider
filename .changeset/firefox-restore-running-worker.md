---
"@usestrider/browser": patch
---

On Firefox, `page.back()` and `page.forward()` to a page that had a dedicated worker running no longer time out, and `page.workers` lists the restored worker.
