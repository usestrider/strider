---
"@usestrider/browser": patch
---

Wake a pending `Expect.toBeHidden` when any iframe embedding the locator becomes hidden, including across origins. Changes inside the locator's own frame still wake the wait directly.
