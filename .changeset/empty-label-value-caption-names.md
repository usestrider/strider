---
"@usestrider/browser": minor
---

Name fields, button inputs, and tables with an empty label, `value`, or caption as Chromium names them to assistive technology.

- A text field with a `<label>`, even an empty one, is no longer named by its `placeholder` or `aria-placeholder`: `getByRole("textbox", { name: "Search" })` no longer finds `<label for="q"></label><input id="q" placeholder="Search">`. Use `getByPlaceholder("Search")`, or put the text in the label. Its `title` still names it.
- A submit, reset, button, or image input with `value=""` is named by its `title` again, which no longer doubles as its description. Without a `title` it has no name, not `Submit` or `Reset`. A `value` of only whitespace is still its name.
- A table with an empty `<caption>` is named by its `title` again, which no longer doubles as its description, and never by its `summary`. Named through another element's `aria-labelledby`, it gives its content.
