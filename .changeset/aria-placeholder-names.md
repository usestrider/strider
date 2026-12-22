---
"@usestrider/browser": minor
---

Name text fields and rich text editors from `aria-placeholder`, as Chromium does. An `input` of type text, password, number, search, tel, email, or url, or a `textarea`, with no label, `title`, or non-empty `placeholder`, is named by its `aria-placeholder`, so role queries with `name` find it and snapshots show the name. A `placeholder` with line breaks is read without them. An element with `role="textbox"` or `role="searchbox"`, or one made editable by its own `contenteditable` attribute, such as a rich text editor, is named by its `aria-placeholder` ahead of its text and its `title`, which stays its description; an editable element keeps such a name even under a role that otherwise has none, such as `generic` or `paragraph`. Other inputs, such as checkboxes, radios, and date, range, color, and button inputs, are no longer named by `placeholder`: a query or assertion that matched one of them by its placeholder text no longer does.
