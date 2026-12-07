---
"@usestrider/browser": patch
---

A command that fails because the connection ended now says why. `Protocol.SessionEnded` has an optional `description` when `why` is `connectionLost`, the transport's account of the loss, such as "The WebSocket closed with code 4123: Oh my!" or the browser's exit, and its message quotes it. A WebSocket that closes during the connect handshake fails the connect with a `ConnectionFailed` whose hint carries its close code and reason, where it said only "The session ended: connectionLost".
