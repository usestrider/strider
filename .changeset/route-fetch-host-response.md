---
"@usestrider/browser": patch
---

Add `Route.fetch` for request-phase handlers. Send a separate scoped HTTP request through an Effect client, share the context's cookies across redirects, and use the response to decide what the browser receives.
