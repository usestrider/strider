---
"@usestrider/browser": minor
---

The body of a response a route fulfilled with a `Content-Encoding` is now decoded, as the page reads it. Response
body subscriptions gave the encoded bytes the route sent: code that decompresses them itself has to stop, on every
browser. HAR and trace recordings now have route-fulfilled bodies on Chromium, which recorded none, and on stock
WebKit for a stylesheet the page canceled. `NetworkResponse.BodyLimit` applies to the decoded length, except on
Firefox, where a fulfilled body with a `Content-Encoding` is what Firefox decoded, read from the browser: it is held
to the limit by its encoded size, and can be unavailable, as a server's body can.
