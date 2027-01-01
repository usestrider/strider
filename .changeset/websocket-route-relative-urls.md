---
"@usestrider/browser": patch
---

With a script WebSocket route, the page's `new WebSocket` resolves a URL against the document's base URL, as the standard does. On Firefox it threw in a new page's blank document, even for an absolute URL. On every browser it threw a `TypeError` for a relative URL in a `srcdoc` or `about:blank` iframe and for an invalid URL, which now throws a `SyntaxError`, as it does without the route, and on Chromium and WebKit it ignored `<base href>`. On Firefox, whose own `WebSocket` ignores `<base href>`, a path-relative URL under one can differ with a route from without it. An observed socket now reports the URL the browser's socket has.
