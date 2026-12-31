---
"@usestrider/browser": patch
---

A document that opens while `clock.adjust`, `setTime`, or `pauseAt` runs, such as an iframe one of the page's timers adds or a page it redirects to, now starts at the time the operation moves to. It used to start behind the clock by the whole step, until the next operation. While the operation runs, such a document is ahead of the page that opened it, and a timer it sets counts from that time.
