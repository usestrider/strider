---
"@usestrider/browser": minor
---

Read an accessible name from content in its CSS `text-transform`, as Chromium does. Text, `::before` and `::after` content, and an SVG text box's text inside another element's name are read uppercased, lowercased, or capitalized as they render: `uppercase` and `lowercase` in the language of the text's element, and `capitalize` by word, where a word can continue across inline elements. `full-width` is ignored, text without a layout box (as in a `display: none` subtree read through `aria-labelledby`) is read as written, and attributes such as `aria-label`, `alt`, and `title`, and an embedded control's value, stay as written. So `<button style="text-transform: uppercase">aBc</button>` is named `ABC`: a role query with an exact or regular-expression `name`, or a name assertion, that matched the written text no longer does, and snapshots show the transformed name. Snapshot text and `getByText` still read the text as written.
