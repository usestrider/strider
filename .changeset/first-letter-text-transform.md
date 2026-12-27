---
"@usestrider/browser": minor
---

Read a block's first letter in its `::first-letter`'s `text-transform` in an accessible name from content, as Chromium does. With `button { text-transform: lowercase }` and `button::first-letter { text-transform: uppercase }`, `<button>SAVE</button>` is named `Save`, where it was `save`: a role query with an exact or regular-expression `name`, or a name assertion, that matched the old name no longer does, and snapshots show the new one. Snapshot text and `getByText` still read the text as written.
