---
"@usestrider/browser": patch
---

On Chromium, report what a cross-site iframe logs and throws as `page.back()` or `page.forward()` restores its page, where the iframe then moves to its parent's renderer or is removed before the restore has finished.
