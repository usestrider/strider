---
"@usestrider/browser": patch
---

Chromium: what a page and its same-site iframes log, console messages and uncaught exceptions alike, is reported in the order they logged it when `page.back()` or `page.forward()` restores the page. A cross-site iframe's messages aren't ordered against the page's.
