---
"@usestrider/browser": patch
---

`Expect.toBeFocused` now passes for a shadow host whose shadow tree holds the focused element, as
`document.activeElement` counts it, instead of only for the deepest focused element reachable through open shadow
roots.
