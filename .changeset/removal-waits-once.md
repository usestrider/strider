---
"@usestrider/browser": patch
---

Removing a WebSocket route, a WebSocket observation, or an exposed binding while a page has a dialog open now waits at most one command timeout on Chromium and stock WebKit, not several. On Chromium, such a removal no longer drops the context's other routes, observations, and bindings from that page, and once the dialog closes, the page's iframes lose the removed one too.
