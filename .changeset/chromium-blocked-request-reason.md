---
"@usestrider/browser": patch
---

On Chromium, a request the browser blocks itself, such as a script the page's content security policy refuses or a
plain HTTP resource on an HTTPS page, now fails with the browser's reason for the block (`csp`, `mixed-content`, and
so on) as its error text, in the request's failure, its `RequestFailed` event, and a blocked navigation's error,
instead of an empty text.
