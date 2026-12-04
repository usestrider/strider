---
"@usestrider/browser": patch
---

A HAR entry now records the request as a route sent it: where `Route.continueWith` or `Route.fallthroughWith`
changed its URL, method, headers or body and the browser took the change, the entry's `url`, `method`, `headers`,
`queryString`, `postData` and `bodySize` are the changed ones, so `Route.fromHar` replays the recording against the
request the route sent. `NetworkRequest.headersSent` gives the route's headers likewise. Before, both kept the
request as the page made it.
