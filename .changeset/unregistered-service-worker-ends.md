---
"@usestrider/browser": patch
---

On Chromium, a service worker that is unregistered or replaced by a newer version now ends: Strider lets go of it so Chromium can stop it, and its `closed` completes. Before, it kept running for as long as Strider was connected. When connecting to a browser whose service worker script has already run, Strider's `statechange` listener runs after the script's own, so a script that stops propagation or replaces the event methods still keeps the worker running.
