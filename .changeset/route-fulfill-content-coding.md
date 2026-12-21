---
"@usestrider/browser": minor
---

`Route.fulfill` gives the page a body with a `Content-Encoding` decoded on Chromium and stock WebKit, as Firefox already did. Strider decodes `gzip`, `x-gzip`, `deflate`, `br`, and `zstd` before answering, keeping the headers as given; other codings go as given. A body that doesn't decode now fails the page's request, as on Firefox, where it reached the page as raw bytes before. A route that fulfilled compressed bytes expecting the page to receive them undecoded should drop the `Content-Encoding` header.
