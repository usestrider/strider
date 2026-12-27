---
"@usestrider/browser": patch
---

A `fill` of text whose page cancels `beforeinput` and closes itself now succeeds on every browser. It failed with
`TargetGone` on a `designMode` page, and now and then on Firefox in a `contenteditable` element. On Chromium, a `clear`
or empty `fill` that a `designMode` page cancels as it closes now succeeds too, as it does in other fields there.
