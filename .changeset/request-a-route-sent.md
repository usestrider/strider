---
"@usestrider/browser": patch
---

`NetworkRequest.continued(target, request)` gives the request a route sent in place of the one the page made: its URL,
method, headers, and body, where `Route.continueWith` or `Route.fallthroughWith` changed it and the browser took the
change, and `None` otherwise. Request events, `NetworkRequest.history`, and a subscription's `body` still give the
request the page made, so both can be read.
