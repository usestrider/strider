---
"@usestrider/browser": patch
---

Chromium: a same-site iframe that reloads or navigates itself while `page.back` or `page.forward` restores the page, as in `pageshow`, no longer leaves calls such as `frame.evaluate` waiting for a navigation that already ended. Where the iframe changed its URL with `history.pushState` first, `page.frames` lists the new document's URL.
