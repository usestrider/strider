---
"@usestrider/browser": minor
---

A `routeWebSocket` handler now returns its connection's decision, a `WebSocketRoute.Decision`, so a handler that decides nothing no longer compiles. `connection.open` returns the decision, `connectToServer`'s `Server` is one, and the new `connection.fail` refuses the socket: the page sees an `error` event and then a close with code 1006. A handler that ended with `yield* connection.open(...)` or `yield* connection.connectToServer(...)` now returns that result; one that returned without deciding returns `connection.fail` instead.
