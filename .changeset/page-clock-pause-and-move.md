---
"@usestrider/browser": minor
---

Add `clock.pauseAt(at)`, which stops any page clock at a time no earlier than its own and makes it controlled; the timers due on the way fire once, a timer set before the pause keeps the delay it had left, and `resume` runs the clock again. `adjust` now moves `fixed` and `offset` clocks too: an offset clock's wall time and `performance.now()` move by the duration and keep running, and a fixed clock's timers fire while its wall time stays put. `setTime` now moves an `offset` clock, firing its due timers once on a jump forward. The clock script runs every timer and animation frame itself in every mode, so on fixed and offset clocks `setTimeout`, `setInterval`, and `requestAnimationFrame` return the clock's own ids.

`adjust` on a fixed or offset clock and `setTime` on an offset clock no longer fail with `WrongMode`, so code that caught `WrongMode` to detect those modes needs another check; no operation fails with it now.
