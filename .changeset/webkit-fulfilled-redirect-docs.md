---
"@usestrider/browser": patch
---

Clarify stock WebKit's `interception.redirects` capability and the `Route.fulfill` and `Route.fromHar` documentation. Stock WebKit never requests the `Location` target of a redirect a route fulfills. A document navigation can fail with `Frame load interrupted`, and a redirected script's target doesn't load.
