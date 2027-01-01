---
"@usestrider/browser": patch
---

On Chromium, `frame.evaluate` and other operations in an iframe that moves to another site as `page.back()` or `page.forward()` restores its busy page no longer time out, or fail with `The session ended` once the iframe has come back. `page.frames` no longer leaves the iframe out, and gives its new document's URL.
