---
"@usestrider/browser": minor
---

`Expect.toBeFocused` now passes for a shadow host whose shadow tree holds the focused element, as
`document.activeElement` counts it, instead of only for the deepest focused element reachable through open shadow
roots.

This breaks a negated expectation on such a host: `not.toBeFocused` passed there before and now fails. Where a test
expected the host not to be focused while an element inside it was, expect that element to be focused instead.
