---
"@usestrider/browser": patch
---

Add a `description` option to `getByRole`, which matches the accessible description that
`Expect.toHaveAccessibleDescription` reads: the first of the elements `aria-describedby` names; `aria-description`;
a table's caption or a button input's `value`, when that didn't give the name; a `summary`'s content, when
`aria-label` or `aria-labelledby` gave the name; and a `title` that isn't the name. A string matches as a
case-insensitive substring and a regular expression as given, with whitespace collapsed on both sides; `exact` now
applies to both `name` and `description`. With `includeHidden`, a hidden element's description is matched too.
