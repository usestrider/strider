---
"@usestrider/browser": minor
---

An empty text field inside another element's name, such as a checkbox's label or a heading, now adds its `aria-label`, label, `title`, or placeholder, as in Chromium: `Repeat every <input placeholder="5"> days` names its checkbox `Repeat every 5 days`, where it gave `Repeat every days`. A password field with an explicit role adds them too, and never its value. An empty `<input role="combobox">` or `<input role="listbox">` no longer adds the selected option of a list it owns, and a cleared `<textarea>` no longer adds its original text to the name of an element that references it. Queries that match on those names need the new ones.
