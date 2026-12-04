---
"@usestrider/browser": minor
---

`Route.continueWith` and `Route.fallthroughWith` no longer set or remove a request header the browser owns, such as
`Cookie`, `Origin`, `Host`, `Referer`, `Trailer`, or a `Sec-` or `Proxy-` header: the request keeps the browser's value,
as a page's script can't change these either. A continued request now sends the context's cookies as they are when it
goes, so a cookie set through `page.context.cookies` while the route ran reaches the server, where Chromium and
Firefox sent the cookie from when the request paused. Breaking: a change that set `Cookie` or removed `Origin` used to
take effect and now doesn't; to send other cookies, set them with `page.context.cookies.set` before the request.
