---
"@usestrider/browser": minor
---

A call of a function added with `exposeBinding` now reaches the handler when its document goes away right after, such as one made just before a navigation, or from the `pagehide` of a removed iframe (on Firefox, not a cross-site one). Its arguments are read as the call is made, so a change the page makes to them afterwards isn't seen. A handler's failure after the document has gone is logged. A getter that throws now rejects only its own call, and an object passed twice in one call, or a `Proxy` of a plain object or an array, now crosses by value. A `Proxy` of a `Map`, `Set`, `Date`, or `RegExp` is still refused. On WebKit, boxed primitives, `Intl` objects, and other built-ins without fields of their own now cross as they do on Chromium and Firefox.

Some arguments that used to cross as `{}` are now refused. On Chromium and Firefox, an object that only inherits from a browser class such as `URL`, or from `Promise`, `Map`, `Set`, `Date`, or `RegExp`, as `Object.create(URL.prototype)` does: pass a plain object with the fields you need. On Firefox, an `AggregateError` or a `SuppressedError`: pass a plain object with the fields you need instead.
