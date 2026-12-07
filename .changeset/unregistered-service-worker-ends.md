---
"@usestrider/browser": patch
---

On Chromium, a service worker that is unregistered or replaced by a newer version now ends: Strider lets go of it so Chromium can stop it, and its `closed` completes. Before, it kept running for as long as Strider was connected.
