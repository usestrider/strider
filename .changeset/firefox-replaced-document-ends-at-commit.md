---
"@usestrider/browser": patch
---

On Firefox, a navigation that replaces a document now ends that document's iframes and dedicated workers as it commits, so `page.frames` and `page.workers` no longer list them once `goto` returns. They stayed listed until Firefox reported each one's end, which can come after the commit. A replaced iframe's worker now closes with `FrameDetached`, the iframe's own reason, and the replaced document's other workers with `RealmDestroyed`.
