---
"@usestrider/browser": minor
---

Name fields, button inputs, and tables with an empty label, `value`, or caption as Chromium names them to assistive technology.

- A text field with a `<label>`, even an empty one, is no longer named by its `placeholder` or `aria-placeholder`: `getByRole("textbox", { name: "Search" })` no longer finds `<label for="q"></label><input id="q" placeholder="Search">`. Use `getByPlaceholder("Search")`, or put the text in the label. Its `title` still names it.
- A submit, reset, button, or image input with `value=""` falls back to its `title` when no label, ARIA name, or image `alt` names it, and the `title` then doesn't double as its description. Without any of these it has no name, not `Submit` or `Reset`. A `value` of only whitespace is still its name.
- A table with an empty `<caption>` falls back to its `title` when no ARIA name names it, and the `title` then doesn't double as its description; its `summary` never names it. Referenced by another element's `aria-labelledby`, it gives its content, or its `title` when it has none.
- A table with a `<caption>` element, even an empty one, no longer gives its cells to the name of an element it's inside, such as a button, or to a `<label>` or `<legend>`: it gives its caption, its `title`, or nothing. Through `aria-labelledby` and `aria-describedby` it's read as before.
- An element named by a `<label>`, `<legend>`, `aria-labelledby`, or `aria-describedby` reference whose content is blank gives its `title`, where its whitespace counted as its text before.
