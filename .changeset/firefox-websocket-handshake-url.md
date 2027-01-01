---
"@usestrider/browser": minor
---

On Firefox, a WebSocket's handshake now carries the socket's `ws:` or `wss:` URL in requests, responses, routes, and
HAR entries, as on Chromium and WebKit. An `http:` or `https:` URL filter or route pattern no longer matches a
handshake, including one resolved against an `http:` base URL, as `"/socket"` under `http://localhost:3000` is. Write
it with `ws:` or `wss:`, as `ws://localhost:3000/socket`, or with any scheme, as `**/socket`. A handshake to a host
Firefox doesn't consider trustworthy is now a `webSocket` request rather than `other`. `Route.fromHar` no longer
answers a request from an entry answered 101.
