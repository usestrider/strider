---
"@usestrider/browser": minor
---

Accessible names, which `getByRole`, `toHaveAccessibleName`, and snapshots read, now match what Chromium computes for
more native elements:

- A submit, reset, button, or image input is named by its `<label>` first. Before, its value or `alt` won over its
  label.
- A submit, reset, button, or image input with a `value` attribute is named by it, even when it's blank. Without one,
  a submit input is named `Submit` and a reset input `Reset`, before their `title`.
- An image input is named by its `alt`, then its value and `title`, and is named `Submit` when it has none of
  them, never by its `placeholder`. Before, it could be unnamed.
- A `<summary>` is named by its content, and its `title` becomes its description. Before, its `title` named it.
- A table with no `<caption>` is named by its `summary` attribute before its `title`. A caption names its table even
  when it's empty.
- An SVG element other than `<svg>`, such as `<g>`, is named by its `<title>` child, and an SVG link by its
  `xlink:title`.
