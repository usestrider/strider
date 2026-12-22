---
"@usestrider/browser": patch
---

On a Chromium reached with `Chromium.layerConnect`, a service worker that a page registers after connecting now starts
and activates: before, `navigator.serviceWorker.ready` never resolved, because the worker stayed held waiting for a
debugger. Strider now resumes such a worker itself, which also releases any other debugging client's hold on it, as on
a browser Strider launched. A service worker another client held when Strider connected now starts once that client
resumes it; before, Strider's check for the worker's end left it held.
