---
"@usestrider/browser": patch
---

Concurrent `page.close()` calls on the same page now succeed on stock WebKit, Chromium, and Firefox, sending one close
command and preserving the first close's `reason`. Previously, stock WebKit failed the second concurrent close with
`NoSuchTarget (WindowNotFound)`, and Chromium and Firefox could overwrite the first close's `reason` or surface a
wire target-gone rejection (`NoSuchTarget`, `NoSuchFrame`, or `SessionEnded`) as `BackendFailure` instead of treating
the vanished page as closed.
