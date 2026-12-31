---
"@usestrider/browser": patch
---

A call of a function added with `exposeBinding` now reaches the handler when its document goes away right after, such as one made just before a navigation, or from the `pagehide` of a removed iframe (on Firefox, not a cross-site one). Its arguments are read as the call is made, so a change the page makes to them afterwards isn't seen. A handler's failure after the document has gone is logged. A getter that throws now rejects only its own call, and an object passed twice in one call, or a `Proxy`, now crosses by value. On WebKit, boxed primitives, `Intl` objects, and other built-ins without fields of their own now cross as they do on Chromium and Firefox.
