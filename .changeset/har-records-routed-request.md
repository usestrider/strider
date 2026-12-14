---
"@usestrider/browser": patch
---

A HAR entry now records the request as a route sent it: where `Route.continueWith` or `Route.fallthroughWith`
changed its URL, method, headers or body and the browser took the change, the entry's `url`, `method`, `headers`,
`queryString`, `postData` and `bodySize` are the changed ones, so `Route.fromHar` replays the recording against the
request the route sent. Before, the entry kept the request as the page made it, except for its headers on
Chromium. `NetworkRequest.headersSent` likewise gives the headers a route sent, with the new body's
`Content-Length`, where Firefox and WebKit gave the page's.
