---
"@usestrider/browser": patch
---

A locator action whose own input closes its page now completes: a click on a button whose `click` handler calls
`window.close()` no longer fails with `TargetGone` on Firefox, or now and then with `unknown: Rejected (The session
ended: detached)` on Chromium. An action whose page closes before the browser takes its input, such as on Chromium a
press that loses its page, fails with `TargetGone` and the page's close reason instead of a protocol error.
