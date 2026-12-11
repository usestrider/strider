---
"@usestrider/browser": minor
---

`Route.continueWith` and `Route.fallthroughWith` no longer set or remove a request header the browser owns, such as
`Cookie`, `Origin`, `Host`, `Referer`, `Trailer`, or a `Sec-` or `Proxy-` header: the request keeps the browser's value,
as a page's script can't change these either. On Chromium, a request whose headers a route changed now sends the
context's cookies as they are when it goes, where it sent the cookie it had when it paused; Firefox still sends the
cookie it had when it paused. Breaking: a change that set `Cookie` or removed `Origin` used to take effect and now
doesn't; to send other cookies, set them with `page.context.cookies.set` before the request.
