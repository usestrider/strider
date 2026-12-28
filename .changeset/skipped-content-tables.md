---
"@usestrider/browser": minor
---

Keep a table's contents in accessible names and snapshots when the table has `content-visibility: hidden`, which doesn't apply to tables, as the browsers do. Before, `<div role="button">` holding such a table had no name, and a snapshot showed the table empty; the button is now named by the table's text, and the snapshot holds its cells. A role query or assertion that expected the empty name no longer matches.
