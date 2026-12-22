---
"@usestrider/browser": patch
---

On Chromium, a context's network events now report a new service worker's script load, and its routes can fulfill
or abort it. Chromium reported the request only when a page's session also attached service workers, which Strider's
didn't, and the request, sent before the worker has a realm, named no context. A page's session now attaches service
workers and detaches them once the browser session's interception is in place, and the request names the worker's
context. The capability `network.serviceWorkers` is now `supported` on Chromium.
