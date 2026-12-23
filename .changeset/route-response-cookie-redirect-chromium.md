---
"@usestrider/browser": patch
---

On Chromium, a response-phase `Route.continueWith` that adds or replaces a `Set-Cookie` header now stores the
cookie, one that turns a response into a 301, 302, 303, 307, or 308 with a `Location` is now followed, and one that
turns a redirect into another status, such as a 200, is no longer followed, as on Firefox. Chromium's continue
replaced only the headers the page saw, so the cookie wasn't stored and the redirect went where the server said.
Such a response is now sent with the server's body read whole, so it reaches the page only once that body has
arrived; a redirect, a redirect turned into another status, a response to a `HEAD`, and a 1xx, 204, 205, or 304 go
with no body. The read counts against the route's budget: an open-ended stream such as server-sent events continues
as the server sent it, without the change, once the budget runs out, and the route is logged as having taken too
long. Other response changes still stream.
