---
"@usestrider/browser": patch
---

On Chromium, `Locator.tap`'s touch now reaches the page with `identifier` 0, as a first touch is numbered, instead of 1.
