---
"@usestrider/browser": minor
---

On Firefox, `page.back()` and `page.forward()` to a page that had a dedicated worker running no longer time out, and `page.workers` lists the restored worker. `Script.DedicatedWorkerRealmInfo`'s `owners` can now be empty, so code reading `owners[0]` must handle `undefined`.
