---
"@usestrider/browser": minor
---

A function or symbol inside an evaluation argument's object, `Map`, or `Set` now fails with `NotSerializable` at its path, such as `args[0].cb`, as one inside an array already did. It used to be left out silently, so the page saw `{}` for `{ cb: fn }`. The same applies to an exposed binding's answer and to `dispatchEvent`'s `init`. Results still leave functions and symbols out, as `JSHandle.Serialized` describes.
