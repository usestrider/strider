---
"@usestrider/browser": patch
---

Add `ReadonlyLocator.description`, the label `describe` gave a locator, or `None` when it has none. A locator built from a described one carries no label, and calling `describe` again replaces it.
