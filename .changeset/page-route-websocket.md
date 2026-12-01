---
"@usestrider/browser": patch
---

Add `Page.routeWebSocket`, which mocks or proxies the WebSockets of one page and its frames. A page's routes come before its context's, whichever was registered first, and removing one hands its sockets back to the context's routes. It reaches no popup, so it keeps the default timing on stock WebKit and attached Chromium.
