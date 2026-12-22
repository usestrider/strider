---
"@usestrider/browser": patch
---

On Chromium, a service worker that another debugging client holds waiting for the debugger when `Chromium.layerConnect`
connects now starts once that client resumes it, whether that client has its debugger enabled or names a setup script
with the worker's URL. Before, it never ran its script, and `navigator.serviceWorker.ready` stayed pending. Strider sets
no breakpoint on such a worker, and still lets go of it once it is unregistered, from a listener added after the
worker's script has run.
