---
"@usestrider/browser": patch
---

On stock WebKit, a dedicated worker's requests are now attributed to a `Worker` initiator carrying the worker's realm
and the starting frame's navigable (across page and context events, redirects, and request/response routes), with
target-scoped worker lookup and collector cleanup when the worker realm ends.
