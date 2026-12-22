---
"@usestrider/browser": patch
---

On Chromium, a hop whose response arrived over HTTP/1.x and whose load then failed keeps the response's header bytes:
`NetworkRequest.sizes` reports `responseHeadersSize` for it, and its `RequestFailed` carries `responseHeadersBytes`,
so a HAR entry's `response.headersSize` is the count instead of -1. Before, Chromium reported the count only for a load
that finished. Its transfer and body sizes stay unknown after a failure, as on the other browsers.
