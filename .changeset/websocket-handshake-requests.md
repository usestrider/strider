---
"@usestrider/browser": patch
---

On Chromium and stock WebKit, a WebSocket's handshake is now a request with `resourceType: "webSocket"` and its 101
response, as it already was on Firefox, so `NetworkRequest` and `NetworkResponse` subscriptions and histories have
it, and a HAR recording with `webSocketFrames` has an entry for each socket with its messages, where before it had
none and dropped them. A HAR recording also keeps the messages a socket sent before the recording followed it,
which a page script's reports could lose.
