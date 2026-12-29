---
"@usestrider/browser": minor
---

A control inside a label, a heading, or another element's name now adds its value when it has one, and otherwise its
label, as in Chromium. These names change:

- A combobox with no selected option that can take focus, or is a button, adds the text it shows, such as a select-only
  combobox's chosen value. Before, it added nothing.
- Any other combobox or listbox with no selected option, every menu, and a slider, spinbutton, scrollbar, or progress
  bar with no value add what their `aria-labelledby`, `aria-label`, label, or `title` gives. Before, they added nothing.
- A `<select multiple>`, or one with a `size` over 1, with nothing chosen adds its label instead of its first option,
  and a dropdown `<select>` with nothing chosen adds nothing.
- A combobox, listbox, or range control with a value adds it even when it has an `aria-labelledby`. Before, it added
  the text `aria-labelledby` names.
