---
"@usestrider/browser": patch
---

`NetworkRequest.timing`, `sizes`, `failure`, and `redirects` now accept the request a route handler was given, as `headersSent`, `response`, and `end` already did. They refused it before (`RequestUnavailable` with `notRetained`, or `RedirectUnavailable` with `unavailable`) on Chromium and WebKit, which build that request apart from the request event's; on every browser for the request a route sees after an earlier route's `fallthroughWith` changed it; and on Firefox for a redirect hop that carries a route's header change. A request a route paused before its request event, and so named by a provisional hop, is read by the hop the event made. A copied or decoded request is still refused.
