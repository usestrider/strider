---
"@usestrider/browser": patch
---

On Chromium, `page.back()` restoring a page no longer reports again what its dedicated workers logged and threw, or the browser's own messages about them, such as a CSP violation.
