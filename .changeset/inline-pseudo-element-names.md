---
"@usestrider/browser": minor
---

Accessible names and snapshots no longer add a space around the text of a `::before` or `::after` whose `display` is `contents`, `inline list-item`, or a ruby display such as `ruby` or `ruby-text`. That text is laid out inline, so `one<span>two</span>three`, with `word` before `two`, is now named `onewordtwothree`, not `oneword twothree`. An exact name or a snapshot written with the space no longer matches.
