---
"@usestrider/browser": patch
---

Fix the hint of a `Timeout` from `Locator.drop`, `Locator.setInputFiles` with files made in the page, and a synthetic
`Locator.dragTo` whose events may have reached the page: it now always says what the action may have done, such as
"the drop's events may have been sent". The action's own wait for the page and its operation's wait end at the same
deadline, and when the operation's ended first the hint was the generic one about sent input.
