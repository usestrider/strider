---
"@usestrider/browser": minor
---

`page.reload({ bypassCache: true })` now works on Firefox, which refuses WebDriver BiDi's `ignoreCache`: the page's
cache is bypassed until the reloaded document has loaded, with the frames it creates, then set back to what its
routes and overrides say; sooner if the reload fails, is interrupted, or is replaced by another navigation. A
failed restore is logged as a warning. The document and what it and its frames load are fetched from the server again.

`Protocol.Unsupported` has an optional `description`, the browser's own message.

`setInputFiles` and `FileChooser` with a folder, local or remote, are refused as `Unsupported{capability: "upload.folders"}` before the input
changes on Firefox and stock WebKit, whose automation protocols take files only. Stock WebKit used to report success
and leave the input holding one empty, unnamed file; Firefox's refusal named `input.setFiles`. Chromium, launched, still selects the files under the folder.
