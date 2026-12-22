---
"@usestrider/browser": minor
---

Name text fields from `aria-placeholder`, as Chromium does. An `input` of type text, password, number, search, tel, email, or url, or a `textarea`, with no label, `title`, or non-empty `placeholder`, is named by its `aria-placeholder`, so `getByRole("textbox", { name })` finds it and snapshots show the name. An element with `role="textbox"` or `role="searchbox"`, or a `contenteditable` element with no role, such as a rich text editor, is named by its `aria-placeholder` ahead of its `title`. Other inputs, such as checkboxes, radios, and date, range, color, and button inputs, are no longer named by `placeholder`: a query or assertion that matched one of them by its placeholder text no longer does.
