---
"@usestrider/browser": minor
---

Arrays, objects, maps, and sets may now nest 296 levels, on every browser, in an evaluation argument, in `dispatchEvent`'s `init`, and in an exposed function's answer. Past that, an evaluation or `dispatchEvent` fails with `NotSerializable` at the path, and an answer rejects the page's promise with an `Error` that names the path. Chromium ended the whole connection on one that deep, WebKit failed the call as its realm being gone, and Firefox threw a `RangeError`. This refuses some arguments that crossed before, such as 300 levels of objects on Firefox or WebKit: pass less of the value, or keep it in the page and pass a handle. Arguments that broke below the limit now cross to it: one with a handle nested in it on Chromium, which ended the connection past 98 levels, and one with a key such as `constructor` on Firefox.
