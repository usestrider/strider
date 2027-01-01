---
"@usestrider/browser": patch
---

Removing any declaration, such as a route, a WebSocket route or observation, an exposed binding, an init script, or an override, now stops waiting after one command timeout for a page that doesn't answer, as one with a dialog open, rather than one for each command. On Chromium, such a removal no longer drops the context's other routes, observations, and bindings from that page, and once the dialog closes, the page's iframes lose the removed one too.

On Chromium, a removed init script no longer stays in a page, to come back on reload, because an earlier removal on that page went unanswered.
