---
"@usestrider/browser": patch
---

`Route.fulfill`, and a HAR replayed with `Route.fromHar`, now send a body that isn't empty with a `Content-Length`
of its byte length when the response gives none. A response built with `HttpServerResponse.raw` or `stream` used to
reach the page with no `Content-Length` on every browser. A `Content-Length` the response gives is kept, and an
empty body still gets none.
