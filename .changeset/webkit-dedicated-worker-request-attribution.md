---
"@usestrider/browser": patch
---

On stock WebKit, a dedicated worker's requests are now attributed to a `Worker` initiator carrying the worker's realm
and the starting frame's navigable (across page and context events, redirects, and request/response routes), with
target-scoped worker lookup and collector cleanup when the worker realm ends.

On Chromium, a route can receive the dedicated worker's initiator even when its matching Network event arrives after
the pause. If the request ends or the last worker in scope detaches first, the route uses the available frame
attribution. When event loss or attachment to an already-running worker leaves gaps in observation, Chromium routes
in that request scope use any matching event already seen and proceed with the available attribution otherwise.
