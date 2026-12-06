---
"@usestrider/browser": minor
---

`NetworkRequest` and `NetworkResponse` have `headerFields`: the header fields in the order and grouping the browser
reports them. On Chromium, a response's order as received is read back from its HTTP/1 header text; Firefox and
WebKit can report a field sent more than once as one value already joined, which stays one field, except WebKit's
`Set-Cookie`, which is split into a field per cookie. `headers` is now built from the fields on every backend, so a
field sent more than once in names of different case reads as all its values joined on Chromium, where only one was
kept, and several `Set-Cookie` fields read as a line each on WebKit, where they were one value joined with `, `. HAR
exports list the fields and read each cookie of a response. On WebKit, a route that fulfills several cookies sends
them as one value joined with `, `, so the browser no longer refuses the response as invalid. Code that builds a `NetworkRequest` or
`NetworkResponse` itself now supplies `headerFields`.
