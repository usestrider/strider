---
"@usestrider/browser": minor
---

`fill`, `isEditable`, and `toBeEditable` no longer treat a `color` or `range` input with the `readonly` attribute as
read-only. HTML applies `readonly` only to textareas and to text-like, number, and date and time inputs, so such an
input is now filled at once instead of waiting until its deadline and failing with `ReadOnly`. A readonly text,
number, or date input is still refused as before.

This changes what a readonly `color` or `range` input reports: `isEditable` now returns `true` for it, where it
returned `false`. Code that relied on `readonly` to make such an input read as not editable should disable the input
instead.
