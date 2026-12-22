---
"@usestrider/browser": patch
---

A paused request hop whose frame was already gone when the browser first named it for that hop, such as a keepalive
`fetch`'s redirect that Chromium pauses after the frame that sent it was removed, now names no frame:
`NetworkRequest.frame` is `None` and its initiator `Unattributed`. A hop attributed before its frame was removed
keeps naming that frame. On Chromium it used to name the page's main frame, which hadn't sent it, and on stock WebKit
the same held for a paused request whose request event named no frame, such as a service worker's script download.
The page it paused in still decides it, so the page's and its context's routes see it as before, and a paused request
on a worker with no page goes to its context's routes. On Firefox, a redirect announced after its frame was removed
used to name the removed frame in its response and authentication pauses and reach no page or context route; it now
names no frame in every snapshot and reaches the routes of the page it started in, or of its context once that page
is gone.
