---
"@usestrider/browser": minor
---

On Chromium, `inspect` on a page whose isolated world isn't installed now fails at once with `PromptBlocking`, instead of waiting until its deadline, under a dialog nothing will decide from the page or an iframe in its process. A call that could succeed before, because someone closed the dialog in the browser while it waited, now fails: accept or dismiss the dialog first. Under a dialog from an iframe with a process of its own, `inspect` asks for the world, and can wait until its deadline if that iframe's page shares the tab's process after all.
