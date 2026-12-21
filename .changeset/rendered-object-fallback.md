---
"@usestrider/browser": minor
---

Use layout to determine whether an `<object>` contributes fallback children to accessible names and snapshots.
When layout cannot establish that the children render, only eligible CSS-generated text contributes. A
pseudo-element with both `perspective-origin` and `transform-origin` set in pixels can still contribute text while
the object displays an image or embedded document.

A displayed, boxless `display: contents` fallback control that paints only generated text can now stop matching
`getByRole`. Its generated text can still appear in names and snapshots without the control's role or label.
If omitted fallback owns an otherwise visible element through `aria-owns`, that element can disappear from the
whole-page snapshot. It remains available through `getByRole`.
