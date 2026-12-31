---
"@usestrider/browser": patch
---

On Chromium, `evaluate` on a page or frame that shows a dialog nothing will decide now fails at once with `PromptBlocking`. It waited out its deadline and said the page had no document, where nothing had been evaluated on that document before; so did `localStorage` and `sessionStorage`, and an evaluation on an element or a file selection could wait too. While a handler is still deciding a dialog, the `Timeout` of an evaluation that runs out now says the page didn't answer, and names the dialog.
