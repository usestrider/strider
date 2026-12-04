---
"@usestrider/browser": minor
---

`CookieJar.set` now fails with `InvalidInput` for a `sameSite: "none"` cookie that isn't `secure`, on every backend.
Browsers refuse such a cookie: before, Chromium and WebKit reported it set and stored nothing, and Firefox failed with
`BackendFailure`. Pass `secure: true` with `sameSite: "none"`.
