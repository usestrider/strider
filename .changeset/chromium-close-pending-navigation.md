---
"@usestrider/browser": patch
---

On Chromium, closing a page while a navigation waits on its server, or with a dialog open, no longer waits out command
timeouts for what was declared on it, such as a controlled clock, an init script, a binding or a WebSocket route.
Removing an init script during a navigation that then commits no longer makes later `addInitScript` and clock calls
on the page fail with `Script not found`.
