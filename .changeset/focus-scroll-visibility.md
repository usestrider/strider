---
"@usestrider/browser": minor
---

`Locator.focus`, `Locator.press`, and `Locator.pressSequentially` no longer check `visible` by default, and
`Locator.scrollIntoView` checks only `stable`, as Playwright's do. Focusing a zero-height `tabindex` element, or
scrolling to a `visibility: hidden` or zero-height element, succeeds instead of timing out with "The element isn't
visible". `scrollIntoView` still waits while its element has no layout box, as under `display: none`, whatever its
`checks`. A `display: contents` element passes when content it shows has a box, but isn't scrolled to. Pass
`checks: { visible: true }` to wait for a visible element as before.
