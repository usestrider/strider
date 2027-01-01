---
"@usestrider/browser": patch
---

On Chromium, an argument holding `undefined`, `NaN`, a `Date`, a `Map`, a handle, or another value JSON can't carry no
longer adds a frame of Strider's to the stack of a thrown Error or a console call, or moves the columns of the
evaluated function's frames.
