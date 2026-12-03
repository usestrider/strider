---
"@usestrider/browser": patch
---

`Page.screenshot` with `area: { element }` refuses an element with no width or height with `InvalidInput` naming `area`, on every backend. Chromium and Firefox failed it as a `BackendFailure`, and stock WebKit returned a 1 px image.
