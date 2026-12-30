---
"@usestrider/browser": minor
---

The body of a response a route fulfilled with a `Content-Encoding` is now decoded, as the page reads it. Response
body subscriptions gave the encoded bytes the route sent: code that decompresses them itself has to stop. HAR and
trace recordings now have route-fulfilled bodies exactly on every browser, where Chromium recorded none and stock
WebKit none for a stylesheet the page canceled. `NetworkResponse.BodyLimit` applies to the decoded length.
