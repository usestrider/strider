---
"@usestrider/browser": patch
---

A `fill` whose page cancels `beforeinput` and closes itself now succeeds on every browser. It failed with `TargetGone`
on a `designMode` page, and now and then on Firefox in a `contenteditable` element.
