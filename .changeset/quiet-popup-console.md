---
"@usestrider/browser": patch
---

Deliver console messages that stock WebKit replays when a popup opens, including messages it sends before a popup closes during initialization.

On Chromium, preserve buffered events from a worker or out-of-process frame that closes with its page during initialization. Strider processes those events before removing the page.
