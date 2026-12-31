---
"@usestrider/browser": minor
---

On Chromium, `inspect` on a page showing a dialog that nothing will decide now fails at once with `PromptBlocking` when the page or an iframe in its process opened the dialog and the page's isolated world isn't installed yet. It used to wait until its deadline. A call that could succeed before, because someone closed the dialog in the browser while it waited, now fails: accept or dismiss the dialog first. `inspect` still succeeds under a dialog from an iframe in another process. It can still wait until its deadline when that iframe is of the tab's own site inside a cross-site iframe, since it can share the tab's process.
