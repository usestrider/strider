---
"@usestrider/browser": minor
---

Add `clock.pauseAt(at)`, which stops any page clock at a time no earlier than its own and makes it controlled; the timers due on the way fire once, a timer set before the pause keeps the delay it had left, and `resume` runs the clock again. `adjust` now moves `fixed` and `offset` clocks too: an offset clock's wall time and `performance.now()` move by the duration and keep running, and a fixed clock's timers fire while its wall time stays put. `setTime` now moves an `offset` clock, firing its due timers once on a jump forward. The clock script runs every timer and animation frame itself in every mode, so on fixed and offset clocks `setTimeout`, `setInterval`, and `requestAnimationFrame` return the clock's own ids.

`PageClock.WrongMode` is removed, along with its place in `PageClockErrorReason`: every operation now accepts every mode, so nothing failed with it. Code that matches it, such as `Effect.catchReason("PageClockError", "WrongMode", …)`, no longer compiles and can drop that branch.
