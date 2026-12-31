---
"@usestrider/browser": patch
---

On Chromium, `evaluate` on a page or frame that shows a dialog nothing will decide now fails at once with `PromptBlocking`. It waited out its deadline and said the page had no document, where nothing had been evaluated on that document before; so did `localStorage` and `sessionStorage`, and an evaluation on an element or a file selection could wait too. `UserContext.exportStorageState` on Chromium and Firefox, and `FrameLocator.resolve` on Chromium and stock WebKit, now fail the same way instead of timing out; `resolve` still succeeds on Firefox. An export now fails wherever it would read a document of the page showing the dialog, a cross-site iframe's too, which could answer before. While a handler is still deciding a dialog, an evaluation that runs out of time waiting for a page's or frame's isolated world now says the page or frame didn't answer, and names the dialog.
