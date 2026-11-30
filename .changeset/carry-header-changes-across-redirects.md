---
"@usestrider/browser": patch
---

A header that `Route.continueWith` sets or removes now carries to each later hop of the request's redirects on
Chromium and Firefox, applied to the headers the browser sends that hop, so a redirect target sees the change and a
POST that a 303 turns into a GET still drops its body's headers. Before, only the first hop had it. While a request
carries a change, its page pauses every request until that request finishes. Stock WebKit pauses only a redirect's
first hop, so there the change still reaches only that hop.
