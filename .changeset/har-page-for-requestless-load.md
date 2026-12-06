---
"@usestrider/browser": patch
---

A HAR recording now writes a page for each top-level document load it sees, even one the browser sends no request for, such as a `data:` URL, and whatever its `url` filter leaves out. Before, its `pages` came only from its entries, so a recording whose only load was a `data:` document had none. A page's `startedDateTime` is its first load or request.

Stopping a recording, or exporting it, now also records the requests and loads the browser reported before it that the recording hadn't taken in yet, so a load that ends just before `remove` is in the HAR.
