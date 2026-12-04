---
"@usestrider/browser": patch
---

`Locator.press` and `Locator.pressSequentially` put the caret at the start of an `<input>` that wasn't focused before typing, so the text no longer replaces a selection the input kept from before, or, on stock WebKit, the whole value it selects when an input gains focus. A focused input, a textarea, and editable content keep their caret and selection, and `Locator.focus` is unchanged.
