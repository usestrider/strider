---
"@usestrider/browser": patch
---

On Firefox, clicks, other pointer gestures and key presses in an iframe now carry the modifiers held on the page, or
those `modifiers` names. Before, a held Shift could be missing there, or stay down after its release and change what
later key presses typed. A cross-site iframe now hears a `keydown` for a modifier held on the page. A modifier held on
the page also now stays held after the page navigates, and one released since is no longer held on a page restored by
`back()` or `forward()`, or in its iframes.
