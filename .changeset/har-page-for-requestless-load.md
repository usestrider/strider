---
"@usestrider/browser": patch
---

A HAR recording now writes a page in `pages` for each page of the target that loads a top-level document while recording, even one the browser sends no request for, such as a `data:` URL, and whatever its `url` filter leaves out. Before, its `pages` came only from its entries, so a recording whose only load was a `data:` document had none. A page's `startedDateTime` is its first load or request.

A recording now takes in each request, load, WebSocket connection, and WebSocket message as the browser reports it, so its entries and messages are in the order they were reported, and stopping or exporting it keeps everything reported before, such as a load that ends just before `remove`.
