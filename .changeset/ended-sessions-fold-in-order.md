---
"@usestrider/browser": patch
---

A worker or out-of-process iframe that ends while Strider is still setting it up is now recorded as ended at once,
before anything the browser sent afterwards. Before, a Chromium iframe could keep the URL of a document it had left,
and a WebKit worker could appear to outlive the navigation that ended it. A worker that ends while its parent is
still being set up also no longer loses its console messages.
