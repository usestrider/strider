---
"@usestrider/browser": patch
---

A routed WebSocket connection's `send` and `close`, and a routing handler's `open` and `connectToServer`, record
whether their own command, the message, the close, the mock's open, or the server connection, reached the page;
the commands that prepare or clean up a connection record nothing. A send that was on its way when the page closed,
which Firefox answers with a missing-realm error and stock WebKit never answers, used to fail with `TargetGone` whose
`diagnostics.dispatch` was `NotSent` and whose `operationId` was the operation that installed the route; it now
reports `MayHaveBeenSent` and its own operation's id. A `connectToServer` whose page ends before the socket opens
fails with its own operation's id and dispatch too. A send refused before its message left, such as to a realm
already gone or past the routing limits, still reports `NotSent`.
