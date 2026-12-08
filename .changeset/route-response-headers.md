---
"@usestrider/browser": patch
---

A response a route answered is reported with the route's headers. On Chromium, a fulfilled response's
`NetworkResponse.headers` now include its `Set-Cookie`, and a response continued with new headers reports them
instead of the network's. On Firefox, a response a route paused is reported once the browser accepts the route's
decision, with the status and headers it continued with. On Chromium, `Route.continueWith` at the response phase with only new headers, or
only a new status, now applies them instead of being refused and continuing the response unchanged.
