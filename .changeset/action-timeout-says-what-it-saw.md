---
"@usestrider/browser": patch
---

An action's `Timeout` no longer says the browser didn't answer when the action had already seen why it couldn't go on. This happened when the deadline passed during one of the action's later calls into the page, such as `dragTo`'s check of its target, and now the hint gives the reason seen.
