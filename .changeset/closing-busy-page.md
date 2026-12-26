---
"@usestrider/browser": patch
---

Closing a page whose script never yields no longer waits 30 seconds or more for each thing declared or held on it: init
scripts, routes, settings, bindings, WebSocket routes, overlays, JavaScript handles, and held keys and buttons, on
Chromium, Firefox, and stock WebKit. Each release is still started, and the close waits 2 seconds for one the page
doesn't answer, then not for the ones after it. In a context with several pages, it can wait 2 seconds for the context
and 2 seconds for the page.
