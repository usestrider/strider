---
"@usestrider/browser": minor
---

Put the spaces in an accessible name from content where Chromium puts them. A visible `<wbr>`, an `img` with `alt`, an inline element named by `aria-label` or `aria-labelledby`, a form control such as `<output>`, an `<iframe>`, an `svg` with content, a `display: contents` child or slot, and an `aria-owns` element from another block are now set apart, so `one<wbr>two` is named `one two`. Content that renders nothing, such as a `display: none` element or an empty `inline-block`, no longer adds a space, and a block or positioned `::before` or `::after` is spaced from the content inside its element rather than from what surrounds it. A role query with an exact or regular-expression `name`, or a name assertion, that matched the old spacing no longer does. Snapshot text and `getByText` are unchanged.
