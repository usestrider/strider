---
"@usestrider/browser": patch
---

`Expect.toBeFocused` now passes for a shadow host whose shadow tree holds the focused element, as CSS `:focus` and
`document.activeElement` count it, instead of only for the innermost focused element.
