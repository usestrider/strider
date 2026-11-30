---
"@usestrider/browser": patch
---

`Expect.toBeChecked` takes options: `checked: false` waits for an unchecked element, and `indeterminate: true` waits
for the mixed state, a checkbox input whose `indeterminate` property is set or `aria-checked="mixed"` on a checkbox,
menuitemcheckbox, option, or treeitem. Combining `indeterminate: true` with `checked` is a type error, and dies at run
time. A failure now reports a mixed element as `"indeterminate"`. `pipe(Expect.toBeChecked)` and
`Expect.toBeChecked(locator)` work as before.
