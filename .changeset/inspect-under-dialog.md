---
"@usestrider/browser": minor
---

On Chromium, `inspect` on a page showing a dialog that nothing will decide now fails at once with `PromptBlocking` when the isolated world isn't installed and the dialog is known to block the page's process (its frame is in that process, or has the page's origin), instead of waiting until its deadline. A call that could succeed before, because someone closed the dialog in the browser while it waited, now fails: accept or dismiss the dialog first. `inspect` still succeeds where the world is already installed, or the dialog is from an iframe in another process. It can still wait until its deadline where a dialog blocks the page without being known to, such as one from another subdomain nested in a cross-site iframe.
