---
"@usestrider/browser": patch
---

An `option` or `treeitem` whose `aria-checked` is absent, empty, `undefined`, or unrecognized now reads as unchecked, as the other ARIA checkable roles do, instead of failing with `WrongElement`. `isChecked` returns `false`, `Expect.toBeChecked({ checked: false })` passes, the `checked: false` role filter matches it, and `uncheck` sends no input. `check` clicks it and then requires `aria-checked="true"`, failing with `StateUnchanged` when the page doesn't set it, so a listbox or tree that sets `aria-checked` only once an item is checked can be driven.
