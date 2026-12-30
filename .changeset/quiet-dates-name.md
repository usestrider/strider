---
"@usestrider/browser": minor
---

A date, time, datetime-local, month, or week input inside a label, a heading, or another element's name now adds its
label, as in Chromium, not its value. These names change:

- One with an `aria-label` or a `<label>` adds that label, in a name from content and through an `aria-labelledby` or
  `aria-describedby`. Before, it added its value.
- One with only a `title` adds the title in a label or heading. An `aria-labelledby` or `aria-describedby` that reaches
  it still reads its value.
- One with none of these adds nothing to a label or heading. An `aria-labelledby` or `aria-describedby` that reaches it
  still reads its value.
- One with `role="button"` or another role named from content, and no label, now adds its value, where it added its
  `title` or nothing.

A browser without one of these types, as Firefox is without `week` and `month`, treats the input as a text field, so it
still adds its text ahead of its label.

A locator or expectation that matched the old name exactly no longer matches it.
