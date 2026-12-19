---
"@usestrider/browser": patch
---

Reuse same-frame stability observations under an uncontended input permit across all stability-checked locator actions
(`dblclick`, `hover`, `tap`, `dragTo`, `scrollIntoView`, and actions with explicit `checks.stable`) unless an
`overlay.actions` annotation ran on that attempt, and overlap the initial `mouseMoved` and first `mousePressed` on
Chromium for plain multi-click sequences (`dblclick` and `click({ clickCount })`).
