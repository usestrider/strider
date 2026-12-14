---
"@usestrider/browser": minor
---

On stock WebKit, `NetworkRequest.headersSent` for a request a route continued now includes what the network added,
such as `Cookie`, `Content-Length` and `Host`, once the request finishes. A routed request that redirects or fails
still leaves those out.

**What breaks:** on stock WebKit, `headersSent` on a request a route paused returned as soon as the response started.
It now waits until the response's body has finished loading, so on a slow or endless response, such as an event
stream, it can fail with `Deadline.Timeout` where it used to return at once.

**How to migrate:** read `request.headers` where the headers the page asked for are enough, or await `headersSent`
after the body has loaded. For a response that doesn't end, give the call a short `Deadline.within` and handle its
`Timeout`.
