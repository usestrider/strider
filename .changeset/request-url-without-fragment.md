---
"@usestrider/browser": minor
---

Report a request's and a response's URL without its fragment on Firefox and WebKit, as on Chromium. A navigation to `/page#top` sends a request for `/page`, but Firefox and WebKit reported `/page#top` for the request, its response, and the request a route saw, and a route for `/page` didn't match it on Firefox. `NetworkRequest.url`, `NetworkResponse.url`, and route and HAR matching now use the URL without its fragment on every browser; the page's and frames' URLs keep it.

A route or other URL filter that names a fragment, such as `**/page#top`, no longer matches on Firefox and WebKit, and code that read the fragment from a request's or response's URL there no longer finds it. Drop the fragment from the filter, and read it from the page's or frame's URL instead.
