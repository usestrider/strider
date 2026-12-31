---
"@usestrider/browser": patch
---

On Chromium, the body of a request already under way when a `body` subscription or recording starts is now read whole,
instead of failing with `why: "evicted"` or coming back with part of it missing. Where the browser doesn't have all of
it, reading it fails with `why: "notCollected"`.
