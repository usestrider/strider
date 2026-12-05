---
"@usestrider/browser": patch
---

On WebKit, a page's dedicated workers end when its main document is replaced, so `goto` to another document returns with them gone from `page.workers` and their `closed` done, as on Chromium and Firefox. WebKit reports no end for them then.
