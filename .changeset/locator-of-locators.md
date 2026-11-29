---
"@usestrider/browser": patch
---

Add `locator(other)` to locators and frame locators, `within(other)`, and `page` to locators. `locator(other)` runs
another locator's query inside each match, so its `nth`, `first` and `last` count within each one, and gives each
element once, in document order; on a frame locator it runs in the iframe's document. The other locator may be built
from the page or from the same frame, whose frames are left out. `within(other)` is `other.locator(this)`, so
`cell.nth(1).within(row)` is the second cell of every row. `page` is the page the locator was built from, the same
object, at the access it was built with. A locator from another page or frame, or a snapshot's ref, passed to
`locator` or `within`, throws.
