---
"@usestrider/browser": minor
---

A locator that finds a label, or text inside one, now stands for the label's control in every state read and form action. `isEnabled`, `isEditable`, `isChecked`, `readValue`, `toBeEnabled`, `toBeDisabled`, `toBeEditable`, `toBeChecked` and `toHaveValue` read the control's state, and `fill`, `clear`, `selectOption` and `setInputFiles` act on the control, where before they read the label itself or failed with `WrongElement`. Actions on a label whose control is disabled now wait for the control to be enabled. A label that is itself an ARIA checkable keeps its own checked state, and visibility is still checked on the label.
