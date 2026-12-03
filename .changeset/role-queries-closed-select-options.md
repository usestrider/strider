---
"@usestrider/browser": patch
---

`getByRole`, accessible names and descriptions, and snapshots now find the options and option groups of a closed `<select>`, which have no box, while the select itself is in the accessibility tree, so `getByRole("option", { name: "HTML" })` finds `<option>&nbsp;HTML</option>`. Role tokens match in any ASCII case, so `role="Button"` is a button. ID references set as elements, through `ariaLabelledByElements`, `ariaDescribedByElements`, `ariaErrorMessageElements` or `ariaOwnsElements`, now count as their attributes' ids do.
