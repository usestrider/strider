---
"@usestrider/browser": patch
---

Concurrent forced `page.close()` calls on the same page now serialize per page on stock WebKit, Chromium, and Firefox,
so once one succeeds, later calls return without sending a duplicate close and preserve the first close's `reason`
(while a forced close still preempts an open `runBeforeUnload: true` prompt and a queued forced close proceeds if an
earlier close is refused). Previously, stock WebKit failed the second concurrent close with `NoSuchTarget
(WindowNotFound)`, and Chromium and Firefox could overwrite the first close's `reason` or surface a wire target-gone
rejection (`NoSuchTarget`, `NoSuchFrame`, or `SessionEnded`) as `BackendFailure` instead of treating the vanished
page as closed.
