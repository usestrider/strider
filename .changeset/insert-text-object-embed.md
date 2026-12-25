---
"@usestrider/browser": patch
---

On Firefox and stock WebKit, `keyboard.insertText` now inserts into a field in the document an `object` or `embed`
shows, as into one in an iframe. It succeeded and inserted nothing. On stock WebKit, an `embed` showing another site's
document takes the text only when its frame says it has the focus; otherwise the call fails with `Reason.Unsupported`,
as it does for a focused `embed` that shows no document on a page with another site's frame.
