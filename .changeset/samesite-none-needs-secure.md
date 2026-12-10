---
"@usestrider/browser": minor
---

`CookieJar.set` now fails with `InvalidInput` for a `sameSite: "none"` cookie that isn't Secure, on every backend.
Browsers refuse such a cookie: before, Chromium and WebKit reported it set and stored nothing, and Firefox failed with
`BackendFailure`. Scope such a cookie by an `https:` URL, which makes it Secure, or pass `secure: true`. A saved storage state holding such a cookie now fails
`Browser.newContext({ storageState })` and `setStorageState` with `InvalidInput` too, before anything is created or
changed, where Chromium and WebKit used to restore the rest without it.
