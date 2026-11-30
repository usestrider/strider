---
"@usestrider/browser": minor
---

Add `NetworkRequest.frame(request)`, the frame a request came from: its document's frame, or for a dedicated
worker's request, the frame whose document started the worker. A `Worker` initiator now has `navigable`, that frame,
`None` for a shared or service worker or where the browser doesn't say; on Chromium it's read from the worker target's
parent frame. A HAR names a dedicated worker's requests' frame as their `pageref` and `_frameref`. Breaking: a
`NetworkRequest.Initiator` of `_tag: "Worker"` constructed by hand needs `navigable`.
