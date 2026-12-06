---
"@usestrider/browser": patch
---

When two trace recordings with `domSnapshots: true` cover a page, each now records an action's step as the action starts. Before, the second recording added its step only after the first had taken its DOM snapshot before the action, so an export taken in that time left out an action already in flight, and the step's start in the second recording was late by that snapshot. This applied to every action with a before snapshot, such as `Locator.click`, `Locator.fill`, and `Page.goto`.
