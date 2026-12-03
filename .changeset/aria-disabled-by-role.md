---
"@usestrider/browser": minor
---

`aria-disabled="true"` now disables only an element whose role supports it, as ARIA 1.2 defines: buttons, links,
checkboxes, textboxes, options, groups, and the other widget roles, set on the element or an ancestor. A heading or
plain text inside a wrapper with `aria-disabled` is now enabled, so `isEnabled`, `toBeEnabled`, and
`getByRole(…, { disabled })` read it as enabled, and actions on it that waited as `Disabled` now proceed; so does
editable content without such a role. Accessibility snapshots already read `aria-disabled` this way. A nearer
`aria-disabled="false"` still doesn't re-enable a control inside a disabled container.
