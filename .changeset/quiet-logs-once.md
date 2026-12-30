---
"@usestrider/browser": patch
---

Fix Chromium reporting console messages and exceptions again. A page's own were repeated when `page.back()` or `page.forward()` restored it, and browser messages, such as a blocked image, were repeated as a cross-site iframe loaded another document or the page gained another iframe of that site. Each is now reported once.
