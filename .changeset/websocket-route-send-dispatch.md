---
"@usestrider/browser": patch
---

A routed WebSocket connection's `send` and `close`, and a routing handler's `open` and `connectToServer`, record
whether their command reached the page. A send that was on its way when the page closed, which Firefox answers with
a missing-realm error and stock WebKit never answers, used to fail with `TargetGone` whose `diagnostics.dispatch` was
`NotSent` and whose `operationId` was the operation that installed the route; it now reports `MayHaveBeenSent` and its
own operation's id. A send refused before its message left, such as to a realm already gone or past the routing
limits, still reports `NotSent`.
