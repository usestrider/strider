---
"@usestrider/browser": patch
---

On Chromium, a service worker that is unregistered or replaced by a newer version now ends: Strider lets go of it so Chromium can stop it, and its `closed` completes. Before, it kept running for as long as Strider was connected. A classic worker with a top-level `function serviceWorker()` declaration overwrites `self.serviceWorker` before Strider's pre-script pause, and a worker whose script had already run when Strider attached—such as one already running on a browser Strider connected to—gets Strider's `statechange` listener after the script's own; in those cases, overwriting `self.serviceWorker`, replacing the event methods, or stopping `statechange` propagation still keeps the worker running.
