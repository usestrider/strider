---
"@usestrider/browser": minor
---

An iframe with no layout box, as under `display: none`, now exposes nothing to accessibility on every browser. A role
query without `includeHidden` matches nothing in it, `toHaveAccessibleName` and `toHaveAccessibleDescription` read
empty strings there, and snapshots hold nothing of its frame. These could read the content on stock WebKit, and on
Firefox in a cross-site iframe. A waiting role query, or an expectation of an accessible name, description, or ARIA
pattern, also wakes as soon as the iframe shows.
