---
"@usestrider/browser": patch
---

Wake pending `Expect.toBeHidden` checks and expectations on visibility-filtered locators when an embedding iframe changes visibility, including across origins. Both `visible: true` and `visible: false` filters respond to iframe changes, including inside composed locators. Changes inside the locator's own frame still wake the wait directly.
