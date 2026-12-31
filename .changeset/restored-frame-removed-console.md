---
"@usestrider/browser": patch
---

On Chromium, a console message is no longer lost when a cross-site iframe restored from the back/forward cache logs it from a frame that its `pageshow` then removes, on a page where Strider keeps a session on the cached iframe, such as one with a route. An exception thrown in such a frame now names its realm.
