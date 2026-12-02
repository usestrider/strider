---
"@usestrider/browser": minor
---

Add `NetworkRequest.frame(request)`, the frame a request came from: its document's frame, or for a dedicated
worker's request, the frame whose document started the worker. A `Worker` initiator now has `navigable`, that frame,
`None` for a shared or service worker or where the browser doesn't say; on Chromium it's read from the worker target's
parent frame. A HAR names a dedicated worker's requests' frame as their `pageref` and `_frameref`. Breaking: a
`NetworkRequest.Initiator` of `_tag: "Worker"` constructed by hand needs `navigable`.

Add `NetworkRequest.Cause` and a request's `cause`, how it started: `Parser`, where the document's markup named the
resource, with its URL, line, and column; `Script`, with the stack it was started from; `Preflight`; or `Other`.
It's `None` where the browser reported nothing. Firefox reports every request's cause as `Other`, and stock WebKit
gives a parser cause no column. The capability `requests.cause` says so. Breaking: a `NetworkRequest` constructed
by hand needs `cause`.
