---
"@usestrider/browser": minor
---

On Chromium, a response-phase `Route.continueWith` now does what it does on Firefox with cookies and redirects. A
`Set-Cookie` it adds or replaces is stored. A response it turns into a redirect is followed, and a redirect it turns
into a status that isn't one, such as a 200, is not. A redirect given another redirect status is followed as the new
status calls for, so a POST answered with a 302 and changed to a 307 is sent again as a POST with its body.

**What breaks:** on Chromium, a response whose `Set-Cookie` the route adds or changes used to stream to the page,
without storing the cookie. It is now sent only once its whole body has arrived, so an open-ended stream, such as
server-sent events, never reaches the page. A body that outruns the route's budget is logged as a route that took too
long, and its cookie isn't stored.

**How to migrate:** for a response that must stream, leave `Set-Cookie` out of the route's change and set the cookie
with `page.context.cookies.set({ name, value, scope: { url } })`.
