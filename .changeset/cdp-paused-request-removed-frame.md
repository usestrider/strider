---
"@usestrider/browser": patch
---

A request a route pauses whose frame Strider doesn't know, such as a keepalive `fetch`'s redirect that Chromium
pauses after the frame that sent it was removed, now names no frame: `NetworkRequest.frame` is `None` and its
initiator `Unattributed`, as its own request event already reports. On Chromium it used to name the page's main frame,
which hadn't sent it, and on stock WebKit the same held for a paused request whose request event named no frame, such
as a service worker's script download. The page it paused in still decides it, so the page's and its context's routes
see it as before. On Firefox, such a request used to reach no route at all and went on unrouted; it now reaches its
page's routes, or its context's when its page is gone.
