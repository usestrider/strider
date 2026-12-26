---
"@usestrider/browser": patch
---

Closing a page whose script never yields no longer waits 30 seconds or more for each thing declared or held on it: init
scripts, routes, settings, bindings, WebSocket routes, overlays, JavaScript handles, and held keys and buttons, on
Chromium, Firefox, and stock WebKit. Each release is still sent; once one has gone 2 seconds without finishing, the
close stops waiting for them.
