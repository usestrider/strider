---
"@usestrider/browser": patch
---

Chromium: a route added while a page is in the back/forward cache, an authentication route included, now gets the requests of the restored page, its same-site iframes, and their dedicated workers, once `page.back()` or `page.forward()` returns.
