---
"@usestrider/browser": patch
---

`getByRole`, accessible names and descriptions, and snapshots now find what a closed `<select>` holds, which has no box: its options, their content, and a container around them, while the select itself is in the accessibility tree and doesn't skip its content, so `getByRole("option", { name: "HTML" })` finds `<option>&nbsp;HTML</option>`. Role tokens match in any ASCII case, so `role="Button"` is a button. ID references set as elements, through `ariaLabelledByElements`, `ariaDescribedByElements`, `ariaErrorMessageElements` or `ariaOwnsElements`, now count as their attributes' ids do.
