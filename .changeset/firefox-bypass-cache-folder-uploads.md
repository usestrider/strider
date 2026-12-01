---
"@usestrider/browser": patch
---

`page.reload({ bypassCache: true })` now works on Firefox, which refuses WebDriver BiDi's `ignoreCache`: the page's
cache is bypassed until the browser starts the reload, then set back to what its routes and overrides say, even if
the reload fails or is interrupted. The document and what it loads are fetched with `cache-control: no-cache`.

`setInputFiles` with a local folder is refused as `Unsupported{capability: "upload.folders"}` before the input
changes on Firefox and stock WebKit, whose automation protocols take files only. Stock WebKit used to report success
and leave the input holding one empty, unnamed file. Chromium, launched, still selects the files under the folder.
