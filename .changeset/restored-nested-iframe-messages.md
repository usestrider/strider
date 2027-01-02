---
"@usestrider/browser": patch
---

Chromium: where an iframe moves to another site as `page.back()` or `page.forward()` restores its busy page, report
what its new document logs and throws after what the old one did, and no longer lose it, or its realm, where the
iframe is inside another one. A message the browser itself writes, such as a blocked image, now names that iframe's
frame rather than the page's main frame.
