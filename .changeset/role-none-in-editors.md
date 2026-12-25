---
"@usestrider/browser": minor
---

`role="none"` and `role="presentation"` are now honored on elements that take no focus but were treated as focusable:
content inside an editor or a design-mode page other than an editing host, HTML and SVG links there included, and
`details`. In an editor, `<img alt="">` is now `presentation`, and the items of a `<ul role="none">` lose their
`listitem` role. A valid `tabindex`, an enabled form control, or a global ARIA attribute still keeps an element's own
role, and so does a link in a part of an editor that isn't editable.

Breaking: role locators, role expectations, and snapshots no longer find these elements under their implicit roles.
