---
"@usestrider/browser": patch
---

On stock WebKit, a dedicated worker's requests are now attributed to a `Worker` initiator carrying the worker's realm
and the starting frame's navigable (across page and context events, redirects, and request/response routes), with
target-scoped worker lookup and collector cleanup when the worker realm ends.

On Chromium, a route now receives the dedicated worker's initiator when the matching Network event follows the
pause on its page or frame session, even if the event comes late. If the request ends, the session reports event
loss, or the last worker in scope detaches first, the route uses the frame attribution available from the pause.
