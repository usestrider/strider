---
"@usestrider/browser": minor
---

Accessible names, which `getByRole`, `toHaveAccessibleName` and snapshots read, follow HTML-AAM for more native
elements:

- An image input (`<input type="image">`) is named by its `<label>` first, then its `alt`, value and `title`, and
  is named `Submit` when it has none of them. Before, its `alt` won over its label and it could be unnamed.
- A `<summary>` is named by its content, and its `title` becomes its description. Before, its `title` named it.
- A table's `summary` attribute names it after its caption and before its `title`.
- A figure whose `<figcaption>` is empty has an empty name, instead of its `title`.
- An SVG element other than `<svg>`, such as `<g>`, is named by its `<title>` child, and an SVG link by its
  `xlink:title`.
