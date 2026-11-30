---
"@usestrider/browser": patch
---

Add a `description` option to `getByRole`, which matches the accessible description: the text of the elements
`aria-describedby` names, else `aria-description`, else a `title` that isn't the name. A string matches as a
case-insensitive substring and a regular expression as given, with whitespace collapsed on both sides; `exact` now
applies to both `name` and `description`. With `includeHidden`, a hidden element's description is matched too.
