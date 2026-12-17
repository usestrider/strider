---
"@usestrider/browser": patch
---

Closing the page of a proxied WebSocket route, with `connection.page.close`, now closes the real server with the same
code and reason. A reason without a code is sent with 1000, and the server receives a close without a code only when
neither is given. Before, only the page saw the caller's close: the connection's teardown, which follows it, closed the
server with `1000 "route removed"`, and a later `connection.server.close` did nothing.
