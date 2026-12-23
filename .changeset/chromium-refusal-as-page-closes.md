---
"@usestrider/browser": patch
---

On Chromium, a call that the browser refuses while a page is closing itself with `window.close()`, such as `page.pdf()`,
now fails with `TargetGone` instead of `BackendFailure`.
