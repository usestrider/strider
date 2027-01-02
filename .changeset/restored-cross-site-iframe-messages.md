---
"@usestrider/browser": patch
---

Chromium: report what a cross-site iframe logs and throws as `page.back()` or `page.forward()` restores its page, where the iframe then navigates or is removed, on a page with no route, binding, init script, or override.
