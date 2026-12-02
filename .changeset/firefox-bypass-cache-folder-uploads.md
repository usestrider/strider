---
"@usestrider/browser": minor
---

`page.reload({ bypassCache: true })` now works on Firefox, which refuses WebDriver BiDi's `ignoreCache`: the page's
cache is bypassed until the browser starts the reload, then set back to what its routes and overrides say, even if
the reload fails or is interrupted, and a failed restore is logged as a warning. The document and what it loads
are fetched from the server again.

`Protocol.Unsupported` has an optional `description`, the browser's own message.

`setInputFiles` and `FileChooser` with a folder, local or remote, are refused as `Unsupported{capability: "upload.folders"}` before the input
changes on Firefox and stock WebKit, whose automation protocols take files only. Stock WebKit used to report success
and leave the input holding one empty, unnamed file; Firefox's refusal named `input.setFiles`. Chromium, launched, still selects the files under the folder.
