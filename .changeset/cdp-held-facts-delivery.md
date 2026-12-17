---
"@usestrider/browser": patch
---

On Chromium, after a page evaluation awaits an iframe's load, `page.frames` and
`PageNavigation.history(page, { frames: "all" })` reflect the new document. The navigation entry retains response
headers Chromium sends after load.
