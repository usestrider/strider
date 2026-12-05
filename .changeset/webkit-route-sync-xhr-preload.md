---
"@usestrider/browser": patch
---

Document two limits of routes on stock WebKit: a route doesn't see a synchronous XHR, which goes to the network
unrouted, and a route whose pattern matches a `<link rel=preload>` URL stops the preload from loading at all.
