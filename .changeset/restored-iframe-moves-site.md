---
"@usestrider/browser": patch
---

On Chromium, `frame.evaluate` and other operations in an iframe no longer time out where the iframe moves to another site as `page.back()` or `page.forward()` restores its busy page, and `page.frames` gives its new document's URL.
