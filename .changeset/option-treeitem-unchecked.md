---
"@usestrider/browser": minor
---

An `option` or `treeitem` whose `aria-checked` is absent, empty, `undefined`, or unrecognized, including a native `<option>`, now reads as unchecked, as the other ARIA checkable roles do, instead of failing with `WrongElement`. `isChecked` returns `false`, `Expect.toBeChecked({ checked: false })` passes, and `uncheck` sends no input. `check` clicks it and then requires `aria-checked="true"`, failing with `StateUnchanged` when the page doesn't set it, so a listbox or tree that sets `aria-checked` only once an item is checked can be driven.

The `checked: false` role filter now also matches these items, which it used to skip. A locator such as `getByRole("option", { checked: false })` can match more elements than before, so one that resolved to a single element may now fail as ambiguous with `Strict`; narrow it, by name for example, to keep it to one.
