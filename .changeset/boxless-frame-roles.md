---
"@usestrider/browser": minor
---

An iframe with no layout box, as under `display: none`, now exposes nothing to accessibility on every browser. A role
query without `includeHidden` matches nothing in it, `toHaveAccessibleName` and `toHaveAccessibleDescription` read
empty strings there, and snapshots hold nothing of its frame. These could read the content on stock WebKit, and on
Firefox in a cross-site iframe. An accessible error message there now reads the hidden content of what it references
too. A wait that can't pass while the iframe has no box also wakes as soon as it shows.
