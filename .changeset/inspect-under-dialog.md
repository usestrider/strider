---
"@usestrider/browser": minor
---

On Chromium, `inspect` on a page showing a dialog that nothing will decide now fails at once with `PromptBlocking` when the dialog keeps it from installing the isolated world, instead of waiting until its deadline. A call that could succeed before, because someone closed the dialog in the browser while it waited, now fails: accept or dismiss the dialog first. `inspect` still succeeds where the world is already installed, or the dialog is from an iframe in another process.
