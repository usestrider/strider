---
"@usestrider/browser": patch
---

`page.route`, `context.route`, and `Har.record`'s `url` accept a `RegExp` or a `URLPattern` object as well as a URL pattern string, as the new `Url.Filter` type. A `RegExp` is tested against the whole URL with its `g` and `y` flags dropped, a `URLPattern` object keeps its `ignoreCase`, both work from another realm, and neither is joined to a `baseURL`. The browser can't read either, so a route given one pauses every request while it is registered.
