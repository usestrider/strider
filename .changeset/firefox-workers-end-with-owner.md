---
"@usestrider/browser": patch
---

On Firefox, a dedicated worker ends when the page, frame, or worker that started it does, so it leaves `page.workers` and its `closed` completes. Firefox can omit the worker's own end, as when a cross-site frame is removed or a page goes to another site while the worker's script loads, and the worker stayed listed and open.

A removed frame's worker now closes with `FrameDetached` on Firefox, the frame's own reason, where it closed with `RealmDestroyed` when Firefox reported its end. Code that matches `closed`'s reason for one should handle both: on Chromium and WebKit it's still `RealmDestroyed`.

On Firefox, a page written with `setContent` keeps working after its `goto` becomes a download: its workers stay listed, and evaluating in it no longer fails with `TargetGone`.
