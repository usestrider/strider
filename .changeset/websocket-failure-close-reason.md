---
"@usestrider/browser": patch
---

Add the close reason `Target.NetworkConnectionFailed`, with the browser's message as `error`, which a WebSocket's `closed` gives when the socket ended on an error, such as a handshake the server refused. On Chromium and stock WebKit such a socket ended `NetworkConnectionClosed` before, the same as one closed normally.
