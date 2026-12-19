---
"@usestrider/browser": patch
---

Pointer actions, `scrollIntoView`, and the `inViewport` and `receivesPointer` checks now wait with `NotVisible`
when the target or an ancestor iframe has no layout box, even with `checks: { visible: false }`. With
`inViewport` enabled, a zero-size box still reports `OutsideViewport` when no nonempty fragment is in view.
