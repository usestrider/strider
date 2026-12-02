---
"@usestrider/browser": patch
---

A snapshot's text now separates the text of block elements and `<br>` with a space, as an accessible name does, so
three `div`s read "One Two Three" instead of "OneTwoThree". A closed `details` now gives only its summary, both in a
snapshot and in a name that references it, and a textarea's textbox no longer has its initial text as a child.
