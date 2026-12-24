---
"@usestrider/browser": patch
---

A routed WebSocket connection's `events` now fail with `TargetGone` when its page closes before its route does, even
if a command finds the document gone before the browser reports it; they could end normally. A handler that fails
because another page is gone now closes its connection and logs the failure, where it dropped the connection without
telling the page.
