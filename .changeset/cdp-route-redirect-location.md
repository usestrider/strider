---
"@usestrider/browser": patch
---

On Chromium, a response-phase route that continues a redirect with a new `Location`, through `Route.continueWith`,
now sends the page to that `Location`, as on Firefox. Before, the redirect's response reported the route's
`Location` while the page went where the server's had pointed. Strider now answers such a redirect itself, with the
route's status or the server's and the route's headers, and a `Set-Cookie` among those headers is stored. Chromium
sends no raw headers or blocked-cookie details for that redirect.
