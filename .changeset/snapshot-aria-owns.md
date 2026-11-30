---
"@usestrider/browser": patch
---

Snapshots and `Expect.toMatchAria` follow `aria-owns`: an element another names there appears under its owner, after the owner's own children, instead of where it is in the document. The first element in the document to name it owns it, an element can't own itself or an element that contains it, and an owned element stays out of the tree when where it is hides it, as under an `aria-hidden` ancestor. A locator's snapshot includes the elements its subtree owns and leaves out one inside it that an element outside owns.
