---
"@usestrider/browser": minor
---

Add `Page.observeWebSockets` and `UserContext.observeWebSockets` (`WebSocketObservation`), which watch a page's WebSockets through a page script, with `implementation: "script"`, so their messages and closes are reported as `NetworkConnection`s on every backend, Firefox included. While a registration is in place, a `NetworkConnection` subscription on its page or context is accepted on Firefox, whose refusal otherwise names `observeWebSockets`; on Chromium and WebKit the script's reports come in addition to the browser's. Each `NetworkConnection` says which reported it in `observedBy` (`"browser"` or `"script"`), and `NetworkConnection.Filter`'s `observedBy` takes one; `"browser"` fails with `Unsupported` on Firefox. The capability `networkConnections.script` lists what the script can't see.

Breaking: `NetworkConnection.Frame`'s `payload` gains `Omitted { size }`, for a message over 1 MiB the script doesn't copy. An exhaustive match on `payload._tag` must handle `Omitted`.
