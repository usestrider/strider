---
"@usestrider/browser": patch
---

`Locator.hover` no longer waits for the element to be enabled. A move activates nothing, so hovering a disabled button, or a span inside one, to show its tooltip now succeeds at once instead of timing out with "The element is disabled". Pass `checks: { enabled: true }` to wait as before.
