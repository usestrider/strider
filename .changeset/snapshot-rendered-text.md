---
"@usestrider/browser": patch
---

A snapshot's text now separates the text of block elements and `<br>` with a space, as an accessible name does, so
three `div`s read "One Two Three" instead of "OneTwoThree"; a `display: contents` element, in a snapshot or a name,
adds no space of its own. A closed `details` now gives only its summary, in a snapshot's text, in the names a
snapshot infers from text or a nearby label, and in a name that references it, and a textarea's textbox no longer has
its initial text as a child.

A name a snapshot infers from an element's text or a nearby label now reads text as the snapshot's text does: hidden
elements add nothing to it, and block elements are separated by a space.
