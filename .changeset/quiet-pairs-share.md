---
"@usestrider/browser": minor
---

A result that holds one object, array, `Map`, or `Set` in several places now arrives, on every browser and in an exposed
function's arguments, with one object in each of those places:

- On Chromium and Firefox, such a result failed with `NotSerializable` as nested too deep. On Chromium, a `Date` or
  `RegExp` held twice also arrived as an invalid date or an empty pattern the second time.
- On WebKit and in an exposed function's arguments, each place got its own copy. Changing the object in one place now
  changes it in the others.

A value that contains itself still fails, and the message now says that it refers to itself.
