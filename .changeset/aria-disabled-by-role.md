---
"@usestrider/browser": minor
---

`aria-disabled="true"` now disables only an element whose role supports it, as ARIA 1.2 defines: buttons, links,
checkboxes, textboxes, options, groups, and the other widget roles, set on the element or an ancestor. A heading or
plain text inside a wrapper with `aria-disabled` is now enabled, so `isEnabled`, `toBeEnabled`, and
`getByRole(…, { disabled })` read it as enabled, and actions on it that waited as `Disabled` now proceed. Editable
controls with no such role, such as a password input or a plain `contenteditable` element, are no longer made
non-editable by it, so `isEditable`, `toBeEditable`, and `fill` treat them as editable. Accessibility snapshots now
also mark supported container roles, such as `group`, `toolbar`, and `row`, disabled under `aria-disabled`. A nearer
`aria-disabled="false"` still doesn't re-enable a control inside a disabled container.
