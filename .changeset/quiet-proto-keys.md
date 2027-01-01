---
"@usestrider/browser": patch
---

Keep an own `__proto__` key in what a page sends back. An evaluation's result, and what a page passed to an `exposeBinding` handler, lost such a key, and the object inherited the key's value as its prototype, so a page could choose what it appeared to hold. The key now arrives as an ordinary property. A header named `__proto__` is also no longer dropped when Chromium sends a changed request or when a route continues or fulfills a response, nor is an attribute of that name in a trace's DOM snapshot.
