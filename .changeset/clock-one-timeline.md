---
"@usestrider/browser": patch
---

Fix a page clock's timer set in controlled time missing its exact deadline across `resume` and `pauseAt`. A running clock's wall time read the browser's `Date.now()` while its timers ran on `performance.now()`, and the two drift apart by a millisecond, so after `pauseAt` a timer could fire a millisecond early or stay pending at its deadline. The wall time of an offset or resumed clock now runs on the same timeline as its timers, and `pauseAt` rounds both up to the next whole millisecond together. A timer set while the clock runs is due on `performance.now()`, which can read a fraction of a millisecond, so after `pauseAt` it's due at the first whole millisecond at or after its deadline, which can be 1 ms past the wall time it was set at plus its delay.

A frame given a same-origin address as it is attached now keeps the page clock's `performance.now()`, `performance.timeOrigin`, and animation frame times once its own document replaces its blank first one, and its wall time no longer falls behind the page's.
