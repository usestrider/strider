---
"@usestrider/browser": minor
---

Snapshots ignore `aria-owns` claims from frames and from hidden owners, including those hidden by closed
`details` or suppressed `object` fallback. A visible target appears under the first eligible owner in document
order, or at its original position when no eligible owner claims it. An owned wrapper hidden by
`visibility: hidden` still gives its visible descendants to its owner. Locator snapshots use the same ownership
as page snapshots.
