---
"@usestrider/browser": minor
---

An element whose role is only the implicit `generic`, such as a bare `a`, a `div`, a `span`, or an element with an
unknown role token, now takes its accessible name from `aria-label`, `aria-labelledby`, or `title`, as the browsers and
Playwright do, in `toHaveAccessibleName`, role locators' `name` filter, and snapshots. Only an explicit `role="generic"`
still has an empty name. A `role="none"` or `role="presentation"` on such an element with `aria-label`,
`aria-labelledby`, or `aria-roledescription` is now ignored as a conflict, so the element keeps its `generic` role.

Breaking: code that relied on these elements having an empty name, such as `getByRole("generic", { name: "" })` or a
snapshot written without their labels, now sees the label.
