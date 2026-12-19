---
"@usestrider/browser": minor
---

`CookieJar.set` now validates `{ url }` scopes and accepts only `http:` and `https:` URLs, failing with
`CookieJarError` (`Reason.InvalidInput`, `input: "scope"`) before reaching the browser for any other scheme (such as
`about:blank`, `data:`, `file:`, `ftp:`, `ws:`, or `wss:`) or an unparseable URL, with the rejected URL in the error
hint redacted under `Diagnostics.CurrentPreset`.

**What breaks:** Passing a non-`http:`/`https:` `scope.url` previously succeeded on Firefox, stock WebKit, and
`Browser.layerTest` (and on Chromium for host-bearing non-HTTP(S) schemes such as `ftp:` or `ws:`), and failed with
`BackendFailure` on Chromium for empty-host URLs such as `about:blank` or `data:`. All of those now fail with
`InvalidInput` before calling the backend.

**How to migrate:** Pass an `http:` or `https:` URL in `scope: { url }`, or use `scope: { domain, path }`.
