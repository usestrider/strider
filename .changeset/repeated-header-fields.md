---
"@usestrider/browser": minor
---

`NetworkRequest` and `NetworkResponse` have `headerFields`: each header field as the browser reports it, in order, a
name sent more than once listed once for each time. `headers` is now built from it on every backend, so a field sent
more than once in names of different case reads as all its values joined in order on Chromium, where only one was
kept, and several `Set-Cookie` fields read as a line each on WebKit, where they were one value joined with `, `. HAR
exports list the fields as sent and read each cookie of a response. On WebKit, a route that fulfills several cookies
no longer makes the browser refuse the response as invalid. Code that builds a `NetworkRequest` or
`NetworkResponse` itself now supplies `headerFields`.
