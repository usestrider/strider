---
"@usestrider/browser": patch
---

A route's `Route.continueWith`, or `Route.continue` or the default after a `Route.fallthroughWith`, whose new URL has
another scheme than the request's (such as `file:` for an `http:` request) is now refused on every backend: the
refusal is logged and the request continues to its own URL. Before, Chromium sent the request to the new URL and the
navigation failed with `net::ERR_UNKNOWN_URL_SCHEME`, and stock WebKit never finished the request. Routes below a
`fallthroughWith` still see the new URL and can fulfill or abort it.
