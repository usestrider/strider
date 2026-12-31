---
"@usestrider/browser": patch
---

On Chromium, a request a cross-site iframe had in flight as its page was left now reports its end after `page.back()`
restores the page from the back/forward cache. It never did, and a redirect of it was reported as a new request.
