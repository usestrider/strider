---
"@usestrider/browser": patch
---

An invalid `Date` in an evaluation's argument or a binding's answer now fails as `NotSerializable` at its path instead of throwing a `RangeError`, and a `Map` with a key that has no string form now crosses instead of throwing a `TypeError`.
