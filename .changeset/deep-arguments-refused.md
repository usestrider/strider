---
"@usestrider/browser": minor
---

An evaluation argument, or an exposed function's answer, whose arrays, objects, maps, and sets nest more than 296 levels now fails as `NotSerializable` at its path, on every browser. Chromium ended the whole connection on one that deep, WebKit failed the call as its realm being gone, and Firefox threw a `RangeError`. This refuses some arguments that crossed before, such as 300 levels of objects on Firefox or WebKit: pass less of the value, or keep it in the page and pass a handle. Arguments that broke below the limit now cross to it: one with a handle nested in it on Chromium, which ended the connection past 98 levels, and one with a key such as `constructor` on Firefox.
