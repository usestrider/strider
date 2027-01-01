---
"@usestrider/browser": patch
---

On Chromium, a new page's first document has what its context added by script: exposed bindings, init scripts, the clock, and script WebSocket routes. They were missing until the page navigated, so a page filled with `setContent` had the real clock, no bindings, and the browser's own `WebSocket`.
