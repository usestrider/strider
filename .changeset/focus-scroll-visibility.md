---
"@usestrider/browser": minor
---

`Locator.focus`, `Locator.press`, and `Locator.pressSequentially` no longer check `visible` by default, and
`Locator.scrollIntoView` checks only `stable`, matching Playwright. Focusing a zero-height `tabindex` element, or
scrolling to a `visibility: hidden` or zero-height element, succeeds instead of timing out with "The element isn't
visible". `scrollIntoView` still waits while its element has no box, as under `display: none`, whatever its
`checks`. Pass `checks: { visible: true }` to wait for a visible element as before.
