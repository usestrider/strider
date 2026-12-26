---
"@usestrider/browser": patch
---

Closing a page whose script never yields no longer waits 30 seconds or more for each thing declared or held on it: init
scripts, routes, settings, bindings, WebSocket routes, overlays, JavaScript handles, and held keys and buttons, on
Chromium, Firefox, and stock WebKit. Each release is started, and the close waits up to 2 seconds for it. While one
stays unfinished, the page's other releases aren't waited for. Several such pages, and a context they share, can each
add a wait.
