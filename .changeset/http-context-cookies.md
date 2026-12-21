---
"@usestrider/browser": patch
---

Add `UserContext.withCookies` to share a browser context's cookies with an Effect HTTP client. The wrapper sends the context's matching cookies and saves response cookies before the next browser action.
