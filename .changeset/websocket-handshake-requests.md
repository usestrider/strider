---
"@usestrider/browser": patch
---

On Chromium and stock WebKit, a WebSocket's handshake is now a request with `resourceType: "webSocket"` and its 101
response, as it already was on Firefox, so `NetworkRequest` and `NetworkResponse` subscriptions and histories have it,
and a HAR recording with `webSocketFrames` has an entry for each socket with its messages, where before it had none
and dropped them. Their events name no frame, so the handshake's `initiator` is `Unattributed`, and it is delivered to
its page's subscriptions; its HAR and trace entries name that page as `pageref`, with no `_frameref`. A HAR recording
also keeps a socket's messages from its first, with event history off or trimmed too, gives each of the browser's
sockets the messages of its own handshake even beside another to the same URL, and matches a page script's socket in an
iframe to its handshake; when a page opens more than one same-URL socket whose handshakes can't be told apart by frame,
script observation keeps the handshake entries with no messages rather than risking a swap, while `webSocketFrames: true`
stays exact.
