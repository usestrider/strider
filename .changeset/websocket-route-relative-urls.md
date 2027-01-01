---
"@usestrider/browser": patch
---

With a script WebSocket route, the page's `new WebSocket` resolves a relative URL against the document's base URL, as the standard does, so one in a `srcdoc` or `about:blank` iframe no longer throws, and `<base href>` is followed. Firefox's own `WebSocket` ignores `<base href>`, so a path-relative URL under one can differ there with a route from without it. On Firefox, an absolute URL no longer throws in a new page's blank document. An invalid URL throws a `SyntaxError`, as it does without the route, not a `TypeError`. An observed socket reports the URL the browser's socket has.
