---
"@usestrider/browser": patch
---

On Chromium, a route that intercepts a redirected hop before the browser reports the redirect request now preserves its
fulfilled body, continued request overrides, and `NetworkRequest` waits. Previously, Chromium's Fetch pause could arrive
ahead of the redirect's network request event and lose its association when the redirect was announced, causing body
subscriptions on a fulfilled redirect target to fail with `BodyUnavailable` (`evicted`), `NetworkRequest.continued` to
miss route overrides, and `NetworkRequest.headersSent`, `NetworkRequest.response`, and `NetworkRequest.end` on the
paused request to read it as withdrawn or evicted. Pending pauses are now queued per redirect chain and adopted onto the
redirect's hop when it is reported, keeping fulfilled bodies, overrides, and waits intact across single and multi-hop
redirects.
