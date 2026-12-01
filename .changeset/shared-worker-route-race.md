---
"@usestrider/browser": patch
---

On Chromium, a shared worker's requests no longer sometimes go past its context's routes. Chromium sets up a shared worker's request interception once, when the worker's script has been fetched, and never applies interception enabled after that. In a context with a request route, the session of the frame that creates a shared worker now holds the worker's script request until the worker's interception is in place.
