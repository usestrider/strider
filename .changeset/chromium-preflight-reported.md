---
"@usestrider/browser": patch
---

On Chromium, a cross-origin request's CORS preflight, the `OPTIONS` request the browser sends before it, is now in
the page's request and response history, with cause `Preflight` and the frame or dedicated worker whose request it
precedes as its initiator. Chromium names no frame for a preflight, only the request it precedes, so it was reported
as unattributed and no page saw it or its response, though the page's routes were asked about it.
