---
"@usestrider/browser": patch
---

A request header that `Route.continueWith` sets or removes now carries to each later hop of the request's redirects
on Chromium and Firefox, applied to the headers the browser sends that hop, so a redirect target sees the change.
Headers the route left alone follow the browser's redirect rules: a POST that a 303 turns into a GET drops its
body's headers unless the route set one. A route matching a later hop sees the change and changes on top of it.
Before, only the first hop had it. While a request carries a change, its page pauses every request, until the
request finishes or fails, the page closes, or the bounded request history lets it go. On Firefox, a 301, 302, 303,
307 or 308 with a `Location` that a `redirect: "manual"` fetch doesn't follow can't be told from a followed one, so
the page keeps pausing until one of the last two. Stock WebKit pauses only a redirect's first hop, so there the
change still reaches only that hop.
