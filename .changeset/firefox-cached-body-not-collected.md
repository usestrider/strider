---
"@usestrider/browser": patch
---

On Firefox, reading the body of a response served from the browser's cache or a service worker fails with `BodyUnavailable`, `why: "notCollected"`, saying Firefox keeps no body for such a response. It failed as `evicted` before, though nothing was evicted.
