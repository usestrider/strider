---
"@usestrider/browser": patch
---

On Chromium, a download started by a `target="_blank"` link or `window.open` to an attachment is reported on the page that opened the new page, as on Firefox, so `Download.next(page)` on that page receives it. It was reported on the new page, which the browser closes once the download starts. A popup that loaded a page of its own still reports the downloads it starts.
