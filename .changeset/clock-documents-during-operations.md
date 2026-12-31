---
"@usestrider/browser": patch
---

A document that opens as `clock.adjust`, `setTime`, or `pauseAt` moves the clock, such as an iframe one of the page's timers adds or a page it redirects to, now starts at the time the clock is moving to. It used to start behind the clock by the whole step, until the next operation. Until the operation returns, such a document is ahead of the page that opened it, and a timer it sets counts from that time.
