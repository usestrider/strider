---
"@usestrider/browser": patch
---

A routed WebSocket connection's `events` now fail with `TargetGone` when its page closes before its route does, even
if a command finds the document gone before the browser reports it; they could end normally. Where the page is known
to have closed, the connection gives the page's reason rather than only that the document was destroyed. A handler
that fails because another page is gone, while the socket's own page lives, now closes its connection and logs the
failure, where it dropped the connection without telling the page.
