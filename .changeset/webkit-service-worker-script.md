---
"@usestrider/browser": patch
---

On stock WebKit, a service worker's script download is no longer reported as a request of the page that registered
it: it reaches only the page's context, with no frame, as a service worker's requests do.
