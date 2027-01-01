---
"@usestrider/browser": patch
---

Report, once, what a document on Chromium logged when it was gone before Strider heard the message, as when a frame was removed or loaded another document before Strider connected, or around a back or forward restore. Its `frame` is `none`, and its text is the one string Chromium keeps. A page restored after its WebSocket route was released no longer lists Strider's own `console.debug` call among its messages.
