---
"@usestrider/browser": patch
---

On Firefox, a page that `page.back()` or `page.forward()` restores from the back/forward cache now lists its iframes
again in `page.frames`, and locators and evaluations work in them.
