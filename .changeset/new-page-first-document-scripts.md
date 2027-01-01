---
"@usestrider/browser": patch
---

On Chromium, a new page's first document has what its context added by script: exposed bindings, init scripts, the clock, and script WebSocket routes. They were missing until the page navigated, so a page filled with `setContent` had the real clock, no bindings, and the browser's own `WebSocket`. An init script now runs in that blank document too, so one that reads `localStorage` there is reported as a `SecurityError`, as on Firefox and stock WebKit. A context route also handles a request such a script sends.
