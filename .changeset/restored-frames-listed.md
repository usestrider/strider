---
"@usestrider/browser": patch
---

On Chromium, `back()` and `forward()` could return before a restored page's iframes were in `page.frames`, when an iframe the page added as it was shown loaded first.
