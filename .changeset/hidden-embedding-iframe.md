---
"@usestrider/browser": patch
---

Refresh pending `Expect.toBeVisible`, `Expect.toBeHidden`, and visibility-filtered locator checks when an embedding iframe changes visibility, including across origins. `toBeVisible` keeps waiting if an iframe hides before or as the target appears. Both `visible: true` and `visible: false` filters respond to iframe changes, including in composed locators and when selecting an iframe.
