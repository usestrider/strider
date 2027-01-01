---
"@usestrider/browser": patch
---

A call of an exposed binding no longer stays pending when its page is left and then restored from the back/forward cache: it resolves or rejects with the handler's answer. On Firefox this needs a restore that `page.back()` or `page.forward()` started, not one the page started itself; WebKit doesn't report restores, so nothing changes there. On Chromium and Firefox, a page that has replaced `Symbol` now gets its calls' answers. A binding named `Symbol` no longer stops the ones exposed after it from being installed.
