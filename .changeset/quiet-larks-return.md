---
"@usestrider/browser": patch
---

On Chromium, `page.back()` and `page.forward()` no longer time out where the history entry moves only an iframe. They return the iframe's navigation, whose `frame` is the iframe's id: the first to start, where the entry moves several iframes.
