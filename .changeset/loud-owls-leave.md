---
"@usestrider/browser": patch
---

A call of a function added with `exposeBinding` now reaches the handler when its document goes away right after, such as one made just before a navigation or from the `pagehide` of a removed iframe. Its arguments are read as the call is made, so a change the page makes to them afterwards isn't seen. A getter that throws now rejects only its own call, and an object passed twice in one call, or a `Proxy`, now crosses by value, while a `String` object no longer does on Chromium and Firefox.
