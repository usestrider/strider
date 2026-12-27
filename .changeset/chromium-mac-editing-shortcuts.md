---
"@usestrider/browser": patch
---

On macOS Chromium, editing shortcuts such as `Meta+a`, `Meta+c`, `Meta+v`, and `Meta+z` now edit, as they do on a Mac
keyboard, along with the rest of macOS's shortcuts for moving the caret and deleting, such as `Meta+ArrowLeft`,
`Meta+Backspace`, and `Control+k`. They reached the page before and changed nothing. A headed browser copies to the
machine's clipboard.
