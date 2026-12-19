---
"@usestrider/browser": patch
---

URL and URL-pattern validation `InvalidInput` errors, `RouteError.pattern`, and the `browser.route.pattern` span and
trace attribute now follow `Diagnostics.CurrentPreset`.

Previously, passing a malformed or rejected URL or URL pattern carrying credentials, query tokens, fragments, or
`data:`/`javascript:` payloads to `CookieJar.listFor`, `Browser.newContext`, `Browser.newPage`, `Browser.launch`,
`UserContext.reclaim`, `Page.goto`, `Frame.goto`, `UserContext.grant`, `UserContext.deny`, `Page.route`,
`UserContext.route`, `Page.routeWebSocket`, `UserContext.routeWebSocket`, `Har.record`, or event `url` filters
could echo the raw input (or a credentialed context `baseURL`, `RouteError.pattern`, or `browser.route.pattern`
attribute) verbatim even under the default `"strict"` diagnostics preset.

Under `"strict"`, parseable authority URLs and patterns now strip credentials and fragments and redact query values to
`REDACTED`, `data:` payloads collapse to `data:REDACTED`, `about:blank` and `about:srcdoc` drop queries and fragments,
and unparseable inputs, `javascript:` and unsafe `about:` URLs, non-authority URLs (such as schemeless
`user:password@host`, `blob:`, or `view-source:`), `RegExp` route patterns, non-string runtime values, and raw runtime
`URLPattern` error messages are redacted or withheld. `URLPattern` object descriptions drop `username`, `password`, and
`hash`, redact `search`, collapse `data` payloads, and withhold `javascript` and unsafe `about` patterns. Setting
`Diagnostics.withPreset("local")` continues to show URLs, patterns, and compiler error details whole.
