---
"@usestrider/browser": patch
---

When a worker or out-of-process iframe ends while Strider is still setting it up, its end is now recorded without
waiting for the setup, ahead of what the browser sent afterwards, except that the end of a worker whose parent is
also still being set up is recorded with the parent's other events. Before, a Chromium iframe could keep the URL of a
document it had left, and a WebKit worker could appear to outlive the navigation that ended it. A worker that ends
while its parent is being set up also keeps its console messages, once the parent's setup records the worker.

A WebKit page that swaps processes while Strider is still setting it up now becomes ready, instead of leaving its
operations to wait until their deadline.
