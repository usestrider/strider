---
"@usestrider/browser": patch
---

On Firefox, a dedicated worker ends when the page, frame, or worker that started it does, so it leaves `page.workers` and its `closed` completes. Firefox can omit the worker's own end, as when a cross-site frame is removed or a page goes to another site while the worker's script loads, and the worker stayed listed and open.

On Firefox, a removed frame's worker can now close with `FrameDetached` (the frame's own reason) when the frame's removal arrives before the worker's own destruction or Firefox omits the worker's, and with `RealmDestroyed` when the worker's destruction arrives first. Code that matches `closed`'s reason for one should handle both: on Chromium and WebKit it is still `RealmDestroyed`.

On Firefox, a page written with `setContent` keeps working after a `goto` or link click becomes a download, and recovers once an overlapping navigation that keeps the document (such as a fragment navigation or a 204 response) settles: its existing workers and new dedicated workers started afterward stay listed on the page and end when the page navigates or closes, its console messages and uncaught exceptions (including those emitted before the download) are reported once without attributing worker logs to the frame, and evaluating in it immediately afterward no longer fails with `TargetGone`.
