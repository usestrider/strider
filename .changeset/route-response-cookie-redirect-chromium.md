---
"@usestrider/browser": patch
---

On Chromium, a response-phase `Route.continueWith` that adds or replaces a `Set-Cookie` header now stores the
cookie, and one that turns a response into a 301, 302, 303, 307, or 308 with a `Location` is now followed, as on
Firefox. Chromium's continue replaced only the headers the page saw, so the cookie wasn't stored and the redirect
wasn't followed. Such a response is now sent with the server's body read whole, so it reaches the page only once
that body has arrived, and an open-ended stream such as server-sent events waits until the deadline; a redirect, a
response to a `HEAD`, and a 1xx, 204, 205, or 304 go with no body. Other response changes still stream.
