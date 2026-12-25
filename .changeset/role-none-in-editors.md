---
"@usestrider/browser": minor
---

`role="none"` and `role="presentation"` are now honored on elements that take no focus but were treated as focusable:
anything inside an editor or a design-mode page other than an editing host, links there included, and `details`
anywhere. In an editor, `<img alt="">` is now `presentation`, and the items of a `<ul role="none">` lose their
`listitem` role.

Breaking: role locators, role expectations, and snapshots no longer find these elements under their implicit roles.
