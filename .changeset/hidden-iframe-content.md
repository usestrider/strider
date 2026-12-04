---
"@usestrider/browser": patch
---

An element inside a frame whose iframe is hidden now counts as hidden, cross-origin too: `isVisible` is false, `Expect.toBeHidden` passes, `filter({ visible: true })` excludes it, and an action on it waits with `NotVisible`. Before, each frame judged visibility from its own document alone, so content in an iframe with `visibility: hidden`, `display: none`, or an empty box counted as visible. An iframe with `opacity: 0` hides its content from these reads and expectations, not from actions, as opacity does for any element.
