---
"@usestrider/browser": patch
---

Where elements with no role give their text to their parent in a snapshot, the text of block elements and `<br>` is now
separated with a space, as in an accessible name, so with `snapshot({ sources: "aria" })` three `div`s read
"One Two Three" instead of "OneTwoThree"; a `display: contents` element, in a snapshot or a name, adds no space of its
own. By default, where `div`s with text are `generic` nodes of their own, this separates text around a `<br>` and in
the names a snapshot infers. A closed `details` now gives only its summary, in a snapshot's text, in the names a
snapshot infers from text or a nearby label, and in a name that references it, and text it hides doesn't make an
element a `generic` node. A textarea's textbox no longer has its initial text as a child.

A name a snapshot infers from an element's text or a nearby label now reads text as the snapshot's text does: hidden
elements add nothing to it, and block elements are separated by a space.

A `display: contents` element that a closed `details` or a `textarea` doesn't render now counts as hidden, as one with
a box does: role locators and visibility checks treat it as hidden, and an element that names it in `aria-owns` no
longer brings it into a snapshot.
