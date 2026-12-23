---
"@usestrider/browser": patch
---

The test `strider export test` writes now type-checks when a page is named `Condition` and the test clicks into a
frame. The page's variable hid the `Condition` module the test imports.
