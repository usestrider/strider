---
"@usestrider/browser": minor
---

On Firefox, `NetworkRequest.headersSent` gives the headers the browser sent, `Priority` included, and with a route's
header changes, taking them from the response or the failure rather than the request event. It now waits for that
event, as it does on WebKit.

On Firefox, `NetworkRequest.headersSent` awaited inside a request-phase route handler, before the route continues,
now waits until its deadline and fails with `Deadline.Timeout`, where it returned the request event's headers at
once. Continue the route first, then read the sent headers.

After a route fulfills a redirect, the hop that follows it to the network is reported as served by the network, with
its sizes and sent headers, rather than as the route's.
