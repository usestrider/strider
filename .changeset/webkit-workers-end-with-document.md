---
"@usestrider/browser": patch
---

On WebKit, a page's dedicated workers end when its main document is replaced, so `goto` to another document returns with them gone from `page.workers` and their `closed` done, as on Chromium and Firefox. WebKit can omit their end then, so Strider ends them as the new document commits.
