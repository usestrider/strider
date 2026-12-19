---
"@usestrider/browser": patch
---

Add the `interception.fulfillSetCookie` capability so callers can check whether the browser stores cookies
from route-fulfilled responses, including HAR replay. Chromium and Firefox support it. Stock WebKit exposes
the `Set-Cookie` headers in response events and skips the cookie store. Use `page.context.cookies.set` to set
cookies explicitly on stock WebKit.
