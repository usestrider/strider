---
"@usestrider/browser": patch
---

On Chromium, a service worker that is stopped and started again, as another DevTools client does with
`ServiceWorker.stopWorker` and `ServiceWorker.startWorker`, now runs. Chromium restarts it paused for the debugger on
the session Strider already holds, and Strider didn't resume it, so it never ran. The stopped worker's realm now ends
when it does, so a context's `workers` lists only the restarted worker, which evaluates.
