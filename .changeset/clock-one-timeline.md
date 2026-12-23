---
"@usestrider/browser": patch
---

Fix a page clock's timer missing its exact deadline across `resume` and `pauseAt`. A running clock's wall time read the browser's `Date.now()` while its timers ran on `performance.now()`, and the two drift apart by a millisecond, so after `pauseAt` a timer could fire a millisecond early or stay pending at its deadline. The wall time of an offset or resumed clock now runs on the same timeline as its timers, and `pauseAt` rounds both up to the next whole millisecond together.
