---
"@usestrider/browser": minor
---

An evaluation given an invalid `Date` now fails with `NotSerializable` at its path, where it crashed with a `RangeError`. A page calling an exposed function that answers with one now gets an `Error` naming the path, where it got a generic "handler failed". Empty slots in an array argument, as in `new Array(3)`, now arrive as `undefined`, where they arrived as `null` on Chromium and failed the call on Firefox and WebKit. A page function that looked for `null` there on Chromium should look for `undefined`, or be passed an array filled with `null`. An array with a field named `map`, and a `Map` with a key that has no string form, now cross instead of throwing a `TypeError`.
