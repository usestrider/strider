---
"@usestrider/browser": patch
---

On Chromium and stock WebKit, a WebSocket's handshake is now a request with `resourceType: "webSocket"` and its 101
response, as it already was on Firefox, so `NetworkRequest` and `NetworkResponse` subscriptions and histories have
it, and a HAR recording with `webSocketFrames` has an entry for each socket with its messages, where before it had
none and dropped them. Their events name no frame, so the handshake's `initiator` is `Unattributed`, and it is
delivered to its page's subscriptions. A HAR recording also keeps a socket's messages from its first, with event
history off or trimmed too, and matches a page script's socket in an iframe to its handshake.
