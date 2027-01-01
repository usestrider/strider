---
"@usestrider/browser": patch
---

Chromium: report what a same-site iframe logs and throws as `page.back()` or `page.forward()` restores its page, where the iframe then moves to another site, or is inside another iframe and reloads or navigates. Such a console message names the iframe's frame and can have no arguments.
