---
"@usestrider/browser": patch
---

On Chromium, a service worker that another debugging client holds waiting for the debugger when `Chromium.layerConnect`
connects now starts once that client resumes it. Before, it never ran its script, and `navigator.serviceWorker.ready`
stayed pending; a `debugger;` statement in the worker, or one that client evaluated during the hold, kept it stopped
too. Strider enables no debugger on a service worker that already existed when it connected, and still lets go of it
once it is unregistered, from a listener added after the worker's script has run.
