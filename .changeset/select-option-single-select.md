---
"@usestrider/browser": minor
---

`selectOption` on a `<select>` without `multiple` now selects the first option in document order that matches any choice, where it kept the last, and an empty list of choices leaves the select with no option selected (`selectedIndex` -1), where the browser selected its first option again although the action gave `[]`.
