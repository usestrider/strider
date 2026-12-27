---
"@usestrider/browser": minor
---

Put the spaces in an accessible name from content where Chromium puts them. A visible `<wbr>`, an `img` unless its `alt` is empty, an inline element named by `aria-label` or `aria-labelledby`, a form control such as `<output>`, an `<iframe>`, an `svg` with content, a `display: contents` child, a slot with assigned or fallback content, and an `aria-owns` element from another block are now set apart, so `one<wbr>two` is named `one two`. Content that renders nothing or is left out of the accessibility tree, such as a `display: none` element, a presentational image, or an empty `inline-block` with no element siblings, no longer adds a space (a hidden block in the flow still separates what is around it), and a block or positioned `::before` or `::after` is spaced from the content inside its element rather than from what surrounds it. A role query with an exact `name`, a regular expression that depends on the old spacing, or a name assertion that matched it no longer does.

`aria-hidden` is now read in any case, so `<button aria-hidden="TRUE">` is hidden from `getByRole`.

Snapshot text is spaced as before, and `getByText` is unchanged. A snapshot also drops a sole text child that differs only in white space from a name taken from content, so it doesn't repeat `one two` as `onetwo`.
