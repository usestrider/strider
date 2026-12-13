---
"@usestrider/browser": patch
---

Closing the page of a proxied WebSocket route, with `connection.page.close`, now closes the real server with the same
code and reason; without a code, the server receives a close without one. Before, the server stayed open until the
route was removed and was then closed with `1000 "route removed"`, and a later `connection.server.close` did nothing,
because the shim closed only the page's socket and left the server's to the route's teardown.
