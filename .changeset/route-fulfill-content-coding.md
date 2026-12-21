---
"@usestrider/browser": minor
---

`Route.fulfill` gives the page a body with a `Content-Encoding` decoded on Chromium and stock WebKit, as Firefox already did. Strider decodes `gzip`, `x-gzip`, `deflate`, `br`, and `zstd` (where the program's Node.js has it) before answering, keeping the headers as given; other codings go as given, and so does a response without a body, such as a `HEAD` response or a `304`. A body that doesn't decode now fails the page's request, as on Firefox, where it reached the page as raw bytes before; at stock WebKit's response phase, which can't fail a request, it still goes as given. A route that fulfilled compressed bytes expecting the page to receive them undecoded should drop the `Content-Encoding` header.
