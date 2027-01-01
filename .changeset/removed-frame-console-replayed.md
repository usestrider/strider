---
"@usestrider/browser": patch
---

On Chromium, a console message is no longer lost when the document that logged it is gone before Strider hears of it, as when a frame is removed or loads another document before Strider connects, or around `page.back()` and `page.forward()`. Such a message is reported once, with no `frame`, and its text is the one string Chromium keeps. A page restored after its WebSocket route was released no longer lists Strider's own `console.debug` call among its messages.
