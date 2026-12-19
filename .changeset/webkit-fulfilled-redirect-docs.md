---
"@usestrider/browser": patch
---

Clarify stock WebKit's `interception.redirects` capability limitations and `Route.fulfill` / `Route.fromHar` documentation to note that stock WebKit doesn't follow a redirect a route fulfills, stopping at the `3xx` response instead of requesting its `Location` target.
