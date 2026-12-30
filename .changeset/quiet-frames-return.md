---
"@usestrider/browser": patch
---

On Chromium, a page that `page.back()` or `page.forward()` restores from the back/forward cache now lists its iframes in `page.frames` as the call returns. Locators and evaluations work in them again.
