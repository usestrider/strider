---
"@usestrider/browser": patch
---

A worker or out-of-process iframe that ends while Strider is still setting it up is now recorded as ended before what
the browser sent afterwards, so a Chromium iframe no longer keeps the URL of a document it left, and a WebKit worker
no longer appears to outlive the navigation that ended it. A worker or iframe that ends while its parent is also
still being set up is recorded with the parent's other events, and a worker then keeps its console messages.

A WebKit page whose process is swapped or fails during setup now becomes ready or fails, instead of leaving
operations to wait until their deadline.
