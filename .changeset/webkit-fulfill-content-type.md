---
"@usestrider/browser": patch
---

On stock WebKit, a fulfilled response with no `Content-Type` loads as `text/plain`; it used to fail with "Frame load
interrupted". A `Content-Type` with a space before its parameters, such as `text/html ; charset=utf-8`, now gives the
type without the space, so the document is read as HTML.

Stock WebKit ignores the `charset` a fulfilled response's `Content-Type` names, so its body decodes in the page's
default encoding unless it declares its own, as with `<meta charset>`. The new capability entry
`interception.fulfillCharset` says so: supported on Chromium and Firefox, partial on stock WebKit.
