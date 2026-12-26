---
"@usestrider/browser": patch
---

Closing a page whose script never yields no longer waits 30 seconds or more for each init script, route, setting,
binding, or WebSocket route declared on it in Chromium and stock WebKit. Each release is still sent; once one has gone
2 seconds without finishing, the close stops waiting for them.
