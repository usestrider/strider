---
"@usestrider/browser": minor
---

Snapshots ignore `aria-owns` owners hidden by closed `details`, suppressed `object` fallback, or other conditions.
A visible target appears under the first eligible owner in document order, or at its original position when no
eligible owner claims it. Locator snapshots use the same document-wide ownership as page snapshots.
