---
"@usestrider/browser": patch
---

On Chromium, a response-phase `Route.continueWith` that adds or replaces a `Set-Cookie` header now stores the
cookie, one that turns a response into a 301, 302, 303, 307, or 308 with a `Location` is now followed, and one that
turns a redirect into a status that isn't a redirect, such as a 200, is no longer followed, as on Firefox. A redirect
changed to another redirect status that keeps its `Location`, such as a 302 changed to a 307, is still followed.
Chromium's continue replaced only the headers the page saw, so the cookie wasn't stored and the redirect went where
the server said. A response whose cookie the route adds or changes is now delivered whole: it is sent with the
server's body, read in full, so it reaches the page only once that body has arrived. A redirect, a redirect turned
into another status, a response to a `HEAD`, and a 1xx, 204, 205, or 304 go with no body; a 3xx without a `Location`
keeps its body. The read counts against the route's budget. A response whose body outruns it is logged as a route
that took too long, its cookie isn't stored, and the page still waits for the server to finish the body, so an
open-ended stream such as server-sent events never reaches the page. Other response changes still stream.
