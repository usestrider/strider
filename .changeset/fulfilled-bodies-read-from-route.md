---
"@usestrider/browser": patch
---

The body of a response a route fulfilled is now read from the bytes the route sent, not asked of the browser.
On Chromium, reading such a body with a body subscription failed with `BodyUnavailable` (`evicted`), because
Chromium keeps no copy of a fulfilled body once a body subscription turns on its durable message storage. On
Chromium and stock WebKit, a stylesheet a route fulfilled with an error status failed with `BodyUnavailable`
(`failed`), because the page cancels such a load before its body is read. Both now read the body the route sent,
within `BodyLimit`.
