---
"@usestrider/browser": patch
---

A WebSocket route or observation no longer stays in a loaded page when its scope closes, or its call is interrupted, before or while it is being installed. A document that couldn't answer while it was being installed, as with a dialog open, loses the script when it answers. Observations now restore the page's own `WebSocket` when several registrations share a document.
