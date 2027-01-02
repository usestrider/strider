---
"@usestrider/browser": patch
---

On Chromium, the end of a fetch from a cross-site iframe's dedicated worker is reported when the server answers as the
iframe's page is being left for the back/forward cache.

A streamed body no longer ends as if it were whole when the browser stops sending its bytes before the request ends,
as when a cross-site iframe is restored from the back/forward cache: the stream fails with `BodyUnavailable`,
`why: "evicted"`.
