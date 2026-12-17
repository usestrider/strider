---
"@usestrider/browser": patch
---

`Route.fulfill` now sends a response that has no `Content-Length` and a body that isn't empty with one of the
body's byte length. A response built with `HttpServerResponse.raw` or `stream` used to reach the page with no
`Content-Length` on every browser. A `Content-Length` the response gives, `0` included, is kept, an empty body
gets none added, and a 204 or 205 response still has neither body nor `Content-Length`.
The response to a `HEAD` request now keeps the `Content-Length` of its body, given or measured, and is sent
without the body, which Chromium and WebKit used to pass on to the page.
On WebKit, a route handler for a request held after the server's response now sees the request's method and
headers, as its request event gave them and updated on each redirect, where it used to see `GET` with no headers.
