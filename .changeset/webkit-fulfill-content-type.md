---
"@usestrider/browser": patch
---

On stock WebKit, a fulfilled response with no `Content-Type` loads as `text/plain`; it used to fail with "Frame load
interrupted". A `Content-Type` with a space before its parameters, such as `text/html ; charset=utf-8`, now gives the
type without the space, so the document is read as HTML.
