---
"@usestrider/browser": patch
---

On stock WebKit, `NetworkRequest.headersSent` for a request a route continued with changed headers now gives the
headers the browser sent, with the route's changes, instead of the ones the page asked for: a header the route
removed is no longer listed, and one it set is. For a request a route paused, it now waits until the body has loaded.
A routed request that redirects or fails gives the headers the route sent, without what the network adds, such as
`Content-Length` and `Host`.
