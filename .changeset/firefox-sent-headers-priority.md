---
"@usestrider/browser": patch
---

On Firefox, `NetworkRequest.headersSent` gives the headers the browser sent, `Priority` included, and with a route's
header changes, taking them from the response or the failure rather than the request event. It now waits for that
event, as it does on WebKit.
