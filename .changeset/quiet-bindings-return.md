---
"@usestrider/browser": patch
---

A page restored from the back/forward cache now has the bindings exposed at that time: one added while it was cached
appears in the page and its iframes, and one removed meanwhile is deleted and its waiting calls reject. On Firefox,
calls from a restored page now reach the handler.
