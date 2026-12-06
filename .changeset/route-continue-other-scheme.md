---
"@usestrider/browser": minor
---

A route's `Route.continueWith`, or `Route.continue` or the default after a `Route.fallthroughWith`, whose new URL has
another scheme than the request's is now refused on every backend: the refusal is logged and the request continues to
its own URL. This includes `http:` to `https:` and `https:` to `http:` rewrites, which Chromium and stock WebKit sent
before. A rewrite to a `file:` URL failed the navigation on Chromium with `net::ERR_UNKNOWN_URL_SCHEME`, and stock
WebKit never finished the request. Routes below a `fallthroughWith` still see the new URL and can fulfill or abort it.
