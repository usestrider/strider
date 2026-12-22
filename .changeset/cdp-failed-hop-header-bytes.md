---
"@usestrider/browser": patch
---

On Chromium, a hop whose response arrived over HTTP/1.x and whose load then failed keeps the response's header bytes:
`NetworkRequest.sizes` reports `responseHeadersSize` for it, and its `RequestFailed` carries `responseHeadersBytes`,
so a HAR entry's `response.headersSize` is the count instead of -1. Before, Chromium reported the count only for a load
that finished. Its transfer and body sizes stay unknown after a failure, as on the other browsers.

A held Chromium response released without the late headers it was waiting for, as when its session lost events, no
longer counts its sizes as the network's, whether its load finished or failed: those headers alone say whether it was
a 304's revalidation of a cached response, whose counts aren't its own. Before, a finished revalidation could report
the cached response's sizes as transferred.
