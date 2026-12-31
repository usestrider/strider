---
"@usestrider/browser": minor
---

Operations on a page whose dialog nothing will decide now fail at once instead of timing out:

- `evaluate`, `localStorage` and `sessionStorage` on Chromium, and some evaluations on an element and file selections, fail with `PromptBlocking`.
- `FrameLocator.resolve` on Chromium and stock WebKit fails with `PromptBlocking`. It still succeeds on Firefox.
- `UserContext.exportStorageState` on Chromium and Firefox fails with a `UserContextError` whose reason is `BackendFailure` and whose message names the dialog.

While a handler is still deciding a dialog, a timeout waiting for a page's or frame's isolated world now names the dialog.

Two calls that could succeed under such a dialog now fail, because a cross-site iframe can answer despite it: an `exportStorageState` that needed only that iframe's storage from the page showing the dialog, and, on Chromium, a nested `FrameLocator.resolve` already searching inside that iframe when the dialog opens. Accept or dismiss the dialog, or close its page, before making these calls.
