---
"@usestrider/browser": patch
---

A page that `page.back()` or `page.forward()` restores from the back/forward cache now has the bindings exposed at
that time, and on Chromium so does one the page restores itself: one added while it was cached appears in the page
and its iframes, and one removed meanwhile is deleted and its waiting calls reject. On Firefox, calls from a restored
page now reach the handler. Closing a binding's scope now leaves its function neither on a page it was still being
installed in nor in a document opened while the scope closes. A page that doesn't answer, as with a dialog left open, no longer
keeps a removed context binding on the context's other pages.
