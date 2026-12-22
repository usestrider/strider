---
"@usestrider/browser": patch
---

On Chromium, a service worker that another debugging client holds waiting for the debugger when `Chromium.layerConnect`
connects now starts once that client resumes it. Before, it never ran its script, and `navigator.serviceWorker.ready`
stayed pending. Strider still lets go of such a worker once it is unregistered.
