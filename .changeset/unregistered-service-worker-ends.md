---
"@usestrider/browser": patch
---

On Chromium, a service worker whose registration is gone, by `unregister()` or a newer version replacing it, now ends: Strider lets go of it so Chromium can stop it, and its `closed` completes. Before, it kept running for as long as Strider was connected.
